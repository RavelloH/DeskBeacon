import { z } from 'zod';
const names = [
  'device_info','workspace_open','workspace_info','workspace_cd',
  'fs_list','fs_stat','fs_read','fs_read_many','fs_find','fs_grep',
  'fs_write','fs_edit','fs_manage','fs_archive',
  'exec_foreground','exec_background',
  'background_list','background_get','background_output','background_input','background_stop',
  'operation_get','operation_output','batch_output','transfer_upload','transfer_download','transfer_status','transfer_cancel',
  'net_ports','net_probe','http_request','system_snapshot','system_processes'
] as const;
/** Tools that return bounded structured results and do not include inline binary payloads. */
export const BATCH_TOOL_NAMES = names;
export type BatchToolName = typeof names[number];
/** Operations that are safe to dispatch concurrently on the same device. */
export const BATCH_PARALLEL_TOOLS:ReadonlySet<BatchToolName> = new Set([
  'device_info','workspace_info','fs_list','fs_stat','fs_read','fs_read_many',
  'fs_find','fs_grep','background_list','background_get','background_output',
  'operation_get','operation_output','batch_output','transfer_status',
  'net_ports','net_probe','system_snapshot','system_processes'
]);
export const BATCH_V2_CAPABILITY = 'batch-v2';
const property = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/)
  .refine(key => !['__proto__', 'constructor', 'prototype'].includes(key));
const path = z.array(z.union([property, z.number().int().min(0).max(9999)])).min(1).max(8);
const scalar = z.union([z.string().max(8192), z.boolean(), z.number().finite(), z.null()]);
const reference = z.strictObject({ callId: z.string().min(1).max(64), path });
const binding = z.strictObject({ field: property, from: reference,
  type: z.enum(['string', 'number']) });
const condition = z.strictObject({ from: reference, equals: scalar });
const projection = z.strictObject({ name: property, path });
export const v2CallFields = {
  bindings: z.array(binding).min(1).max(4).optional(),
  when: condition.optional(),
  select: z.array(projection).min(1).max(8).optional(),
};
export const v2BatchFields = {
  version: z.literal(2).optional(),
  maxConcurrency: z.number().int().min(1).max(4).optional(),
  timeoutMs: z.number().int().min(100).max(240_000).optional(),
};

export function batchBindingType(tool: BatchToolName, field: string): 'string' | 'number' | undefined {
  if (field === 'path' && ['fs_list', 'fs_read', 'fs_find', 'fs_grep'].includes(tool)) return 'string';
  if (field === 'maxLines' && tool === 'fs_read') return 'number';
}

export const batchInputSchema=z.object({
  deviceId:z.string().trim().min(1).max(128),
  description:z.string().trim().min(1).max(120),
  stages:z.array(z.object({
    parallel:z.boolean().default(false),
    failFast:z.boolean().default(true),
    calls:z.array(z.object({
      id:z.string().min(1).max(64),
      tool:z.enum(names),
      input:z.record(z.string(),z.unknown()).default({}),
      ...v2CallFields,
    }).strict()).min(1).max(6)
  }).strict()).min(1).max(6),
  maxResultBytes:z.number().int().min(1024).max(8192).default(4096),
  ...v2BatchFields,
}).strict().superRefine((data,ctx)=>{
  const calls=data.stages.flatMap(stage=>stage.calls);
  if(calls.length>16)ctx.addIssue({code:'custom',message:'Batch may contain at most 16 tool calls.',path:['stages']});
  const ids=new Set<string>();
  const previous=new Set<string>();
  if (data.version !== 2 && (data.maxConcurrency !== undefined || data.timeoutMs !== undefined))
    ctx.addIssue({ code: 'custom', message: 'Concurrency and timeout require version 2.', path: ['version'] });
  for(const [stageIndex,stage] of data.stages.entries()){
    for(const [index,call] of stage.calls.entries()){
      if(ids.has(call.id))ctx.addIssue({code:'custom',message:'Batch call IDs must be unique.',path:['stages',stageIndex,'calls',index,'id']});
      ids.add(call.id);
      const itemPath = ['stages', stageIndex, 'calls', index];
      if (data.version !== 2 && (call.bindings || call.when || call.select))
        ctx.addIssue({ code: 'custom', message: 'References, conditions and selections require version 2.', path: itemPath });
      if (data.version === 2 && ['operation_get', 'operation_output'].includes(call.tool))
        ctx.addIssue({ code: 'custom', message: 'Server history calls require a separate call.', path: itemPath });
      for (const ref of [...(call.bindings ?? []).map(binding => binding.from), ...(call.when ? [call.when.from] : [])]) {
        if (!previous.has(ref.callId))
          ctx.addIssue({ code: 'custom', message: 'References must point to a call in an earlier stage.', path: itemPath });
      }
      const bound = new Set<string>();
      for (const binding of call.bindings ?? []) {
        if (bound.has(binding.field) || Object.hasOwn(call.input, binding.field) ||
            batchBindingType(call.tool, binding.field) !== binding.type)
          ctx.addIssue({ code: 'custom', message: 'This binding cannot supply that input field.', path: itemPath });
        bound.add(binding.field);
      }
      if (call.select && new Set(call.select.map(field => field.name)).size !== call.select.length)
        ctx.addIssue({ code: 'custom', message: 'Selected field names must be unique.', path: itemPath });
    }
    for (const call of stage.calls) previous.add(call.id);
  }
});
export type BatchInput=z.infer<typeof batchInputSchema>;
