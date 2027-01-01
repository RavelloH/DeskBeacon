import { batchBindingType, type BatchInput, type BatchToolName } from './batch.js';
import { normalizeToolError } from './errors.js';

export type BatchInvoke = (tool:BatchToolName,input:Record<string,unknown>,callId:string)=>Promise<Record<string,unknown>>;
export type BatchCallResult = {
  id:string;tool:BatchToolName;ok:boolean;durationMs:number;
  result?:unknown;error?:{code:string;message:string};
  truncated?:boolean;resultBytes?:number;operationId?:string;childOperationId?:string;
  skipped?:boolean;
};
type BatchStageResult={index:number;parallel:boolean;results:BatchCallResult[];stoppedEarly:boolean};
const clip=(text:string,n=900)=>text.slice(0,n);
function failure(value:Record<string,unknown>):{code:string;message:string}|undefined{
  if(value.isError===true || value.status==='failed'){
    return {code:String(value.code??'TOOL_ERROR'),message:clip(String(value.message??'Tool failed'))};
  }
  const data=value.data as Record<string,unknown>|undefined;
  // A program exiting with a non-zero code is not a transport failure, but
  // it must obey failFast for a useful development workflow.
  if(data && typeof data.exitCode==='number' && data.exitCode!==0){
    return {code:'EXIT_NONZERO',message:'Command exited with code '+data.exitCode};
  }
  if(data && (data.timedOut===true || data.outputLimit===true || data.cancelled===true)){
    return {code:data.timedOut?'COMMAND_TIMEOUT':data.outputLimit?'OUTPUT_LIMIT':'CANCELLED',
      message:'Command did not complete normally'};
  }
}
function bounded(value:Record<string,unknown>,maxBytes:number){
  const json=JSON.stringify(value);
  const size=new TextEncoder().encode(json).byteLength;
  if(size<=maxBytes)return {result:value};
  // The complete result may be available via operation_get/output. Returning
  // an explicit size indicator is safer than silently emitting broken JSON.
  const opId=typeof value.operationId==='string'?value.operationId:undefined;
  const childId=typeof value.childOperationId==='string'?value.childOperationId:undefined;
  return {truncated:true,resultBytes:size,...(opId?{operationId:opId}:{}),
    ...(childId?{childOperationId:childId}:{}),
    result:{summary:'Sub-tool output exceeds the batch preview budget; call the tool separately or page its output.',
      ...(opId?{operationId:opId}:{}),...(childId?{childOperationId:childId}:{})}};
}

type Scalar = string | number | boolean | null;
type Path = (string | number)[];
function valueAt(value: unknown, path: Path): Scalar | undefined {
  for (const key of path) {
    if (!value || typeof value !== 'object' || (typeof key === 'number') !== Array.isArray(value) ||
        !Object.hasOwn(value, key) || ['__proto__', 'prototype', 'constructor'].includes(String(key))) return undefined;
    value = (value as Record<string | number, unknown>)[key];
  }
  if (typeof value === 'string') return new TextEncoder().encode(value).length <= 8192 ? value : undefined;
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ? value : undefined;
}
export async function executeToolBatch(
  request:BatchInput,invoke:BatchInvoke,shouldStop:()=>boolean=()=>false
):Promise<{stages:BatchStageResult[];completed:number;failed:number;skipped:number;stoppedEarly:boolean;durationMs:number}>{
  const start=Date.now(),stages:BatchStageResult[]=[];
  const total=request.stages.reduce((count,stage)=>count+stage.calls.length,0);
  let completed=0,failed=0,stop=false;
  const v2 = request.version === 2;
  const lookups = new Map<string, Map<string, Path>>();
  const scalars = new Map<string, Map<string, Scalar>>();
  if (v2) for (const { calls } of request.stages) for (const call of calls) {
    for (const ref of [...(call.bindings ?? []).map(binding => binding.from), ...(call.when ? [call.when.from] : [])]) {
      let paths = lookups.get(ref.callId);
      if (!paths) lookups.set(ref.callId, paths = new Map());
      paths.set(JSON.stringify(ref.path), ref.path);
    }
  }
  const execute=async(call:BatchInput['stages'][number]['calls'][number]):Promise<BatchCallResult>=>{
    const began=Date.now();
    if(shouldStop())return {id:call.id,tool:call.tool,ok:false,durationMs:0,error:{code:'CANCELLED',message:'Batch was cancelled'}};
    // A batch grants exactly the same access to one device as a standalone
    // call. The Agent must not switch devices in nested parameters.
    if('deviceId' in call.input && call.input.deviceId!==request.deviceId){
      failed++;
      return {id:call.id,tool:call.tool,ok:false,durationMs:0,
        error:{code:'CROSS_DEVICE_FORBIDDEN',message:'Nested deviceId must match batch deviceId.'}};
    }
    const input = { ...call.input, deviceId: request.deviceId } as Record<string, unknown>;
    const unavailable = () => {
      failed++;
      return { id: call.id, tool: call.tool, ok: false, durationMs: Date.now() - began,
        error: { code: 'BATCH_REFERENCE_UNAVAILABLE', message: 'The earlier call did not return a matching scalar.' } };
    };
    if (v2 && call.when) {
      const value = scalars.get(call.when.from.callId)?.get(JSON.stringify(call.when.from.path));
      if (value === undefined) return unavailable();
      if (value !== call.when.equals) return { id: call.id, tool: call.tool, ok: true, skipped: true, durationMs: 0 };
    }
    if (v2) for (const binding of call.bindings ?? []) {
      const value = scalars.get(binding.from.callId)?.get(JSON.stringify(binding.from.path));
      if (typeof value !== binding.type || batchBindingType(call.tool, binding.field) !== binding.type ||
          Object.hasOwn(call.input, binding.field)) return unavailable();
      input[binding.field] = value;
    }
    try{
      const result=await invoke(call.tool,input,call.id);
      const error=failure(result);
      if (v2 && !error) {
        const paths = lookups.get(call.id);
        if (paths) {
          const found = new Map<string, Scalar>();
          for (const [key, path] of paths) {
            const value = valueAt(result, path);
            if (value !== undefined) found.set(key, value);
          }
          scalars.set(call.id, found);
        }
      }
      const selected = v2 && call.select && !error ? Object.fromEntries(call.select.flatMap(field => {
        const value = valueAt(result, field.path);
        return value === undefined ? [] : [[field.name, value]];
      })) : undefined;
      const preview = selected ? {
        selected,
        ...(typeof result.operationId === 'string' && { operationId: result.operationId }),
        ...(typeof result.childOperationId === 'string' && { childOperationId: result.childOperationId }),
      } : result;
      const output=bounded(preview, v2 ? Math.floor(request.maxResultBytes / total) : request.maxResultBytes);
      if(error)failed++;else completed++;
      return {id:call.id,tool:call.tool,ok:!error,durationMs:Date.now()-began,
        ...(error?{error}:{}),
        ...(typeof result.childOperationId==='string'?{childOperationId:result.childOperationId}:{}),...output};
    }catch(e){
      failed++;
      return {id:call.id,tool:call.tool,ok:false,durationMs:Date.now()-began,
        error:normalizeToolError(e)};
    }
  };
  for(const [index,stage] of request.stages.entries()){
    if(stop||shouldStop())break;
    const results:BatchCallResult[]=[];
    if(stage.parallel && v2){
      let next = 0;
      let halted = false;
      const ordered: BatchCallResult[] = [];
      await Promise.all(Array.from({ length: Math.min(request.maxConcurrency ?? 2, stage.calls.length) }, async () => {
        while (!halted && !shouldStop() && next < stage.calls.length) {
          const callIndex = next++;
          const result = await execute(stage.calls[callIndex]!);
          ordered[callIndex] = result;
          if (stage.failFast && !result.ok) halted = true;
        }
      }));
      results.push(...ordered);
    }else if(stage.parallel){
      // Parallel means independent calls. The shared device pool alone limits command execution.
      results.push(...await Promise.all(stage.calls.map(execute)));
    }else{
      for(const call of stage.calls){
        const result=await execute(call);
        results.push(result);
        if((stage.failFast&&!result.ok)||shouldStop())break;
      }
    }
    const stoppedEarly=stage.failFast&&results.some(r=>!r.ok);
    stages.push({index,parallel:stage.parallel,results,stoppedEarly});
    if(stoppedEarly)stop=true;
  }
  return {stages,completed,failed,skipped:total-completed-failed,
    stoppedEarly:stop||(v2&&shouldStop()),durationMs:Date.now()-start};
}
