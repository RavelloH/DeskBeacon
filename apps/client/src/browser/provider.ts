import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Client,CallToolResult } from '@modelcontextprotocol/client';
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { resolveWindowsJobBinary,windowsJobArgs } from '../process.js';
import { createLinuxBrowserGroup, linuxBrowserCgroup } from './linux-containment.js';
import { defaultBrowserProfileRoot } from './trust.js';

const require=createRequire(import.meta.url);
const version='0.0.88';
const execute=promisify(execFile);
let interactiveWindowsSession:boolean|undefined;
const requiredTools=[
  'browser_tabs','browser_close','browser_navigate','browser_navigate_back','browser_snapshot','browser_type',
  'browser_click','browser_hover','browser_evaluate','browser_select_option','browser_handle_dialog',
  'browser_take_screenshot','browser_wait_for','browser_press_key',
];
const envKeys=['SystemRoot','WINDIR','PATH','COMSPEC','USERPROFILE','USERNAME','LOCALAPPDATA','APPDATA',
  'TEMP','TMP','TMPDIR','ProgramFiles','ProgramFiles(x86)','ProgramW6432','HOMEDRIVE','HOMEPATH'];

export function browserError(code:string,message:string,delivered=false):Error{
 return Object.assign(new Error(code+': '+message),{code,partialResult:{
   disposition:delivered?{delivery:'delivered_unverified',retry:'unsafe'}:{delivery:'not_delivered',retry:'safe'},
 }});
}
export function browserInterrupt(signal:AbortSignal,delivered=false):Error{
 return signal.reason?.name==='TimeoutError'?
   browserError('BROWSER_TIMEOUT','Browser operation exceeded its deadline',delivered):
   browserError('BROWSER_CANCELLED','Browser operation cancelled',delivered);
}
export function probeProvider(){
 if((process.platform!=='win32'&&process.platform!=='linux')||process.arch!=='x64')
  return {available:false as const,code:'UNSUPPORTED_PLATFORM'};
 if(process.platform==='linux'&&!linuxBrowserCgroup())
  return {available:false as const,code:'BROWSER_LINUX_CONTAINMENT_UNAVAILABLE'};
 try{
  const pkg=require.resolve('@playwright/mcp/package.json');
  const cli=join(dirname(pkg),'cli.js');
  const installed=JSON.parse(readFileSync(pkg,'utf8')).version;
  if(installed!==version)return {available:false as const,code:'BROWSER_VERSION_REQUIRED',version:installed};
  require.resolve('@modelcontextprotocol/client/stdio');
  if(process.platform==='win32')resolveWindowsJobBinary();
  if(existsSync(cli))return {available:true as const,version,cli};
 }catch{}
 return {available:false as const,code:'BROWSER_UNAVAILABLE'};
}
export function browserPath(channel:string):string|undefined{
 if(process.platform==='linux'){
  const names=channel==='msedge'?['microsoft-edge-stable','microsoft-edge']:
   channel==='chrome'?['google-chrome-stable','google-chrome']:['chromium','chromium-browser'];
  for(const directory of (process.env.PATH??'').split(delimiter).filter(path=>path.startsWith('/')))for(const name of names){
   const path=join(directory,name);
   try{accessSync(path,constants.X_OK);return path;}catch{}
  }
  return undefined;
 }
 if(channel==='chromium')return undefined;
 const relative=channel==='msedge'?join('Microsoft','Edge','Application','msedge.exe'):
   join('Google','Chrome','Application','chrome.exe');
 return [process.env['ProgramFiles(x86)'],process.env.ProgramFiles,process.env.LOCALAPPDATA]
  .filter((root):root is string=>Boolean(root)).map(root=>join(root,relative)).find(existsSync);
}
export async function browserInteractiveSession(signal:AbortSignal):Promise<boolean>{
 if(process.platform!=='win32')return false;
 if(interactiveWindowsSession!==undefined)return interactiveWindowsSession;
 try{
  const id=await windowsQuery('(Get-Process -Id '+process.pid+').SessionId',signal);
  if(/^\d+$/.test(id))interactiveWindowsSession=Number(id)>0;
 }catch{if(signal.aborted)throw browserInterrupt(signal);}
 return interactiveWindowsSession===true;
}

async function windowsQuery(command:string,signal:AbortSignal){
 const shell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const {stdout}=await execute(shell,['-NoProfile','-NonInteractive','-Command',command],
  {timeout:7500,signal,windowsHide:true,maxBuffer:128*1024});
 return stdout.trim();
}

export async function browserProfileRunning(channel:string,profileRoot:string|undefined,signal:AbortSignal){
 const executable=channel==='msedge'?'msedge.exe':'chrome.exe';
 const defaultRoot=defaultBrowserProfileRoot(channel);
 const targetRoot=profileRoot??defaultRoot;
 try{
  const stdout=await windowsQuery('$session=(Get-Process -Id '+process.pid+').SessionId;'+
   'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "Name=\''+executable+
   '\' AND SessionId=$session" | Select-Object -ExpandProperty CommandLine)',signal);
  const processes=JSON.parse(stdout) as unknown[];
  return processes.some(command=>{
   if(typeof command!=='string'||/\s"?--type(?:=|\s)/i.test(command))return false;
   const dataDirectory=/(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+)))/i.exec(command);
   const path=dataDirectory?.[1]??dataDirectory?.[2]??dataDirectory?.[3];
    return path?Boolean(targetRoot&&relative(targetRoot,path)===''):
     Boolean(defaultRoot&&targetRoot&&relative(defaultRoot,targetRoot)==='');
  });
 }catch{
  if(signal.aborted)throw browserInterrupt(signal);
  throw browserError('BROWSER_PROFILE_UNAVAILABLE','Could not verify that the selected browser profile is already running');
 }
}

export class BrowserProvider {
 private closing?:Promise<void>;
 private constructor(readonly client:Client,private readonly transport:StdioClientTransport,private readonly pid:number|null,
  private readonly closeScope?:()=>Promise<void>){}
 static async start(cli:string,args:string[],cwd:string,signal:AbortSignal,onClose:()=>void,extensionToken?:string){
  if(signal.aborted)throw browserInterrupt(signal);
  const [{Client},{StdioClientTransport}]=await Promise.all([
    import('@modelcontextprotocol/client'),import('@modelcontextprotocol/client/stdio'),
  ]);
  const env=Object.fromEntries(envKeys.flatMap(key=>{
    const value=process.env[key];
    return value===undefined?[]:[[key,value]];
  }));
  if(extensionToken)env.PLAYWRIGHT_MCP_EXTENSION_TOKEN=extensionToken;
  extensionToken=undefined;
  const scope=process.platform==='linux'?await createLinuxBrowserGroup(process.execPath,[cli,...args]).catch(()=>{
    throw browserError('BROWSER_LINUX_CONTAINMENT_UNAVAILABLE','The runtime cannot create a delegated browser cgroup');
  }):undefined;
  const transport=new StdioClientTransport({
    command:scope?.command??resolveWindowsJobBinary(),
    args:scope?.args??windowsJobArgs(process.execPath,[cli,...args],cwd),cwd,
    env,stderr:'ignore',maxBufferSize:6*1024*1024,
  });
  const client=new Client({name:'DeskBeacon',version:'0.3.1'});
  client.onclose=onClose;
  const interrupt=()=>{void transport.close().catch(()=>{});};
  signal.addEventListener('abort',interrupt,{once:true});
  try{
    if(signal.aborted)throw browserInterrupt(signal);
    try{await client.connect(transport,{timeout:10000,signal});}
    finally{delete env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;}
    const listed=await client.listTools({}, {timeout:10000,signal});
    const tools=new Set(listed.tools.map(tool=>tool.name));
    if(requiredTools.some(tool=>!tools.has(tool)))
      throw browserError('BROWSER_VERSION_REQUIRED','Playwright MCP is missing required browser actions');
    if(signal.aborted)throw browserInterrupt(signal);
    return new BrowserProvider(client,transport,transport.pid,scope?.close);
  }catch(error){
    await client.close().catch(()=>{});
    if(scope)await scope.close().catch(()=>{throw browserError('BROWSER_CLEANUP_FAILED','Could not clear the delegated browser cgroup');});
    if(signal.aborted)throw browserInterrupt(signal);
    if((error as {code?:string}).code==='BROWSER_VERSION_REQUIRED')throw error;
    throw browserError('BROWSER_PROVIDER_UNAVAILABLE','Could not initialize the local Playwright MCP provider');
  }finally{signal.removeEventListener('abort',interrupt);}
 }
 async call(name:string,args:Record<string,unknown>,signal:AbortSignal,mutates=false):Promise<CallToolResult>{
  if(signal.aborted)throw browserInterrupt(signal);
  let result:CallToolResult;
  try{result=await this.client.callTool({name,arguments:args},{signal,timeout:150000});}
  catch{
    try{await this.close();}catch{
      throw browserError('BROWSER_CLEANUP_FAILED','Could not verify cleanup after the Playwright connection closed',mutates);
    }
    if(signal.aborted)throw browserInterrupt(signal,mutates);
    throw browserError('BROWSER_PROVIDER_DISCONNECTED','The Playwright connection closed during the call',mutates);
  }
  if(result.isError){
    const matches=(re:RegExp)=>result.content.some(item=>item.type==='text'&&re.test(item.text));
    if(matches(/extension not found|install the Playwright extension/i))
      throw browserError('BROWSER_EXTENSION_UNAVAILABLE','Install the official Playwright extension in the selected browser profile');
    if(matches(/extension did not connect|allow the connection/i))
      throw browserError('BROWSER_APPROVAL_REQUIRED','The Playwright extension connection was not approved');
    throw browserError('BROWSER_ACTION_FAILED','The Playwright provider could not complete the action',mutates);
  }
  return result;
 }
 close():Promise<void>{
  return this.closing??=(async()=>{
    try{await this.client.close();}finally{
      try{await this.transport.close();}finally{await this.closeScope?.();}
      if(this.pid!==null){
        for(let attempt=0;attempt<30;attempt++){
          try{process.kill(this.pid,0);}catch(error){
            if((error as NodeJS.ErrnoException).code==='ESRCH')return;
            throw error;
          }
          await sleep(50);
        }
        throw browserError('BROWSER_CLEANUP_FAILED','The managed provider did not exit');
      }
    }
  })();
 }
}
