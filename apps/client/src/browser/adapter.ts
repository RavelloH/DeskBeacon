import { createHash,randomUUID } from 'node:crypto';
import { lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,unlink } from 'node:fs/promises';
import { isAbsolute,join,relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ForegroundPool } from '../foreground-pool.js';
import { ensurePrivateWindowsDirectory } from '../desktop/native-environment.js';
import { desktopPolicy } from '../desktop/policy.js';
import { browserError,browserInteractiveSession,browserInterrupt,browserPath,browserProfileRunning,BrowserProvider,probeProvider } from './provider.js';
import { boundedText,browserTabLimit,jsonResult,section,tabsFromProvider,type ProviderTab } from './format.js';
import { BrowserFiles } from './files.js';
import { DownloadError } from '../remote-download-file.js';
import { dataDir } from '../config-store.js';
import { loadBrowserTrust, trustSubject, trustTarget } from './trust.js';

type Input=Record<string,any>;
type Tab=ProviderTab&{id:string;owned:boolean;marked:boolean;scriptClosable:boolean};
type Session={
 id:string;grantId:string;mode:'headless'|'headed'|'attached';channel:string;directory:string;
 profile:'ephemeral'|'persistent'|'existing';lease?:string;provider?:BrowserProvider;busy:ForegroundPool;
 closing?:Promise<void>;
 tabs:Tab[];refs:Map<string,{tabId:string;native:string}>;dialogTab?:string;idle?:NodeJS.Timeout;
 files?:BrowserFiles;
 trust?:{current:()=>boolean; stop:()=>void; controller:AbortController};
};
const idleMs=10*60*1000;
const imageBudget=138*1024;
const pageMutations=new Set(['browser_navigate','browser_interact','browser_evaluate','browser_dialog']);

function sessionView(s:Session){
 return {sessionId:s.id,mode:s.mode,channel:s.channel,profile:s.profile,
  ...(s.mode==='attached'&&{approval:s.trust?'trusted':'manual'}),
  state:s.provider?'ready':s.mode==='attached'&&!s.trust?'awaiting_user_approval':'starting'};
}
function tabView(row:Tab){
 return {tabId:row.id,title:boundedText(row.title.replace(/[\u0000-\u001f]/g,' '),512).text,
  url:webTab(row.url)?boundedText(row.url,1024).text:null,
  current:row.current,canClose:row.owned&&row.scriptClosable};
}
function webTab(url:string){return url==='about:blank'||/^https?:\/\//i.test(url);}
function fileTab(s:Session,tab:Tab){
 return s.mode==='headless'&&/^https?:\/\//i.test(tab.url)&&s.tabs.every(row=>row.id===tab.id||
  /^(?:edge|chrome):\/\/downloads(?:-hub|\/all)?\/?$/i.test(row.url));
}
function samePage(a:ProviderTab,b:ProviderTab){return a.url===b.url&&a.title===b.title;}
function sameTab(a:ProviderTab,b:ProviderTab){
 return a.index===b.index&&samePage(a,b);
}
function checkPolicy(mode:Session['mode'],mutates:boolean){
 const {mode:policy}=desktopPolicy();
 if((mutates&&policy==='observe_only')||(mode!=='headless'&&policy!=='headed_allowed'))
  throw browserError('BROWSER_POLICY_DENIED','The selected browser operation is disabled by the device policy');
}
function tabResultUnknown(){
 return browserError('BROWSER_TAB_RESULT_UNVERIFIED','The browser tabs may have changed. Refresh the tab list before attempting another change.',true);
}

async function privateBrowserRoot(signal:AbortSignal){
 if(process.platform==='win32')return ensurePrivateWindowsDirectory('browser',signal);
 signal.throwIfAborted();
 const root=join(await realpath(dataDir),'browser');
 await mkdir(root,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
 const info=await lstat(root);
 if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o077)!==0||info.uid!==process.getuid?.())
  throw browserError('BROWSER_PROFILE_INVALID','The browser state directory must be private to the runtime user');
 return root;
}

export class BrowserAdapter {
 private readonly sessions=new Map<string,Session>();
 private root?:string;
 constructor(private readonly device?:{origin:string;deviceId:string}){}

 private subject(grantId:string){
  return this.device&&trustSubject(this.device.origin,this.device.deviceId,grantId);
 }

 async execute(tool:string,input:Input,grantId:string,operationId:string,cancel:AbortSignal){
  const defaultTimeout=input.action==='attach'?(input.approval==='trusted'?25000:140000):
   tool==='browser_wait'&&input.condition==='delay'?Math.max(20000,input.milliseconds+5000):20000;
  const timeout=AbortSignal.timeout(input.timeoutMs??defaultTimeout);
  let signal=AbortSignal.any([cancel,timeout]);
  if(signal.aborted)throw browserInterrupt(signal);
  if(tool==='browser_status'){
   const policy=desktopPolicy();
   const probe=probeProvider();
   const channels=['msedge','chrome','chromium'].filter(channel=>probe.available&&browserPath(channel));
   const interactiveSession=channels.length>0&&await browserInteractiveSession(signal);
   const subject=interactiveSession&&policy.mode==='headed_allowed'?this.subject(grantId):undefined;
   return {available:probe.available&&channels.length>0,version:probe.version??null,channels,
    modes:!channels.length||policy.mode==='observe_only'?[]:policy.mode==='headed_allowed'&&interactiveSession?
      ['headless','headed','attached']:['headless'],
    interactiveSession,attachRequiresUserApproval:true,persistentDedicatedProfile:true,
    ...(subject&&{trustedAttachSupported:true,trustSubject:subject}),
    fileActions:channels.length&&policy.mode!=='observe_only'?['dedicated-headless-single-tab']:[],
    ...(probe.available?(channels.length?{}:{code:'BROWSER_NOT_INSTALLED'}):{code:probe.code})};
  }
  if(tool==='browser_session'){
   if(input.action==='list')return {sessions:[...this.sessions.values()]
    .filter(s=>s.grantId===grantId&&!s.closing&&!s.trust?.controller.signal.aborted).map(sessionView)};
   if(input.action==='launch'||input.action==='attach'){
    checkPolicy(input.action==='attach'?'attached':input.mode,true);
    return this.start(input,grantId,signal);
   }
  }
  const session=this.sessions.get(input.sessionId);
  if(!session||session.closing||session.grantId!==grantId)throw browserError('BROWSER_SESSION_NOT_FOUND','Browser session is unavailable to this Agent');
  if(!session.provider)throw browserError('BROWSER_APPROVAL_REQUIRED','The browser connection has not completed');
  if(session.trust)signal=AbortSignal.any([signal,session.trust.controller.signal]);
  const mutation=pageMutations.has(tool)||(tool==='browser_tabs'&&input.action!=='list')||
   (tool==='browser_files'&&input.action!=='list_downloads');
  const cancelPending=()=>session.busy.cancelPending(operationId);
  signal.addEventListener('abort',cancelPending,{once:true});
  try{
   return await session.busy.run(operationId,async()=>{
    if(signal.aborted)throw browserInterrupt(signal);
    if(session.closing)throw browserError('BROWSER_SESSION_NOT_FOUND','Browser session has closed');
    if(tool!=='browser_session')checkPolicy(session.mode,mutation);
    await this.checkTrust(session);
    if(session.idle)clearTimeout(session.idle);
    try{
     return await this.executeInSession(session,tool,input,signal);
    }finally{if(!session.closing)this.touch(session);}
   },undefined,15000);
  }catch(error){
   if(signal.aborted&&(error as Error).message.startsWith('CANCELLED:'))throw browserInterrupt(signal);
   throw error;
  }finally{signal.removeEventListener('abort',cancelPending);}
 }

 private async start(input:Input,grantId:string,signal:AbortSignal){
  const probe=probeProvider();
  if(!probe.available)throw browserError(probe.code,'Playwright MCP is unavailable on this device');
  const executable=browserPath(input.channel);
  if(!executable)throw browserError('BROWSER_NOT_INSTALLED','The requested browser is not installed');
  if(this.sessions.size>=8)throw browserError('BROWSER_SESSION_LIMIT','Close an existing session before launching another');
  const attached=input.action==='attach';
  const trusted=attached&&input.approval==='trusted';
  if((attached||input.mode==='headed')&&!await browserInteractiveSession(signal))
   throw browserError('BROWSER_GUI_UNAVAILABLE','This Runtime has no interactive Windows browser session');
  const persistent=!attached&&input.profile==='persistent';
  const profile=persistent?createHash('sha256').update(grantId).digest('hex'):undefined;
  const lease=trusted?JSON.stringify(['trusted',grantId,input.channel,input.profileDirectory]):
   persistent?input.channel+':'+profile:undefined;
  if(lease&&[...this.sessions.values()].some(s=>s.lease===lease))
   throw browserError('BROWSER_PROFILE_BUSY','This Agent already has a connection using the selected profile');
  const id=randomUUID();
  const root=this.root??=await privateBrowserRoot(signal);
  const directory=await mkdtemp(join(root,'session-'));
  const s:Session={id,grantId,directory,channel:input.channel,mode:attached?'attached':input.mode,
   profile:attached?'existing':persistent?'persistent':'ephemeral',...(lease&&{lease}),
   refs:new Map(),tabs:[],busy:new ForegroundPool(1,1)};
  if(this.sessions.size>=8||lease&&[...this.sessions.values()].some(other=>other.lease===lease)){
   await this.removeDirectory(directory);
   throw browserError('BROWSER_SESSION_LIMIT','A concurrent launch reserved the session capacity or dedicated profile');
  }
  this.sessions.set(id,s);
  try{
   const args=['--browser',input.channel==='chromium'?'chrome':input.channel,'--output-dir',directory,'--no-webmcp',
    '--timeout-action','8000','--timeout-navigation','15000'];
   let profileRoot:string|undefined, extensionToken:string|undefined;
   if(attached){
    args.push('--extension','--background','--profile-dir-name',input.profileDirectory,
     '--session-name','DeskBeacon '+id,'--cdp-timeout',String(trusted?Math.min(input.timeoutMs??12000,12000):input.timeoutMs??135000));
    const localProfileRoot=process.env.DESKBEACON_BROWSER_USER_DATA_DIR;
    if(trusted){
     const target=trustTarget(this.subject(grantId),input.channel,input.profileDirectory);
     const credential=await loadBrowserTrust(target,signal);
     const controller=new AbortController();
     const stop=credential.monitor(()=>{
      controller.abort();
      if(s.provider)void this.close(s).catch(()=>{});
     });
     s.trust={controller,stop,current:credential.current};
     signal=AbortSignal.any([signal,controller.signal]);
     profileRoot=credential.profileRoot;
     extensionToken=credential.token;
    }else if(localProfileRoot){
     if(!isAbsolute(localProfileRoot))throw browserError('BROWSER_PROFILE_INVALID','The local browser profile root must be absolute');
     profileRoot=await realpath(localProfileRoot);
    }
    if(profileRoot){
     const endpoint=new URL('extension://'+input.channel+'/'+input.profileDirectory);
     endpoint.searchParams.set('userDataDir',profileRoot);
     args.push('--cdp-endpoint',endpoint.href);
    }
   }else{
    args.push('--executable-path',executable,'--sandbox','--file-paths','absolute');
    if(input.mode==='headless')args.push('--headless');
    if(persistent){
     const saved=join(root,'profile-'+input.channel+'-'+profile);
     await mkdir(saved,{recursive:true});
     if(relative(saved,await realpath(saved))!=='')throw browserError('BROWSER_PROFILE_INVALID','Dedicated profile path is unavailable');
     args.push('--user-data-dir',saved);
    }else args.push('--isolated');
   }
   if(attached&&!await browserProfileRunning(input.channel,profileRoot,signal))
    throw browserError('BROWSER_PROFILE_NOT_RUNNING','Open the selected browser profile on this device before attaching');
   checkPolicy(s.mode,true);
   try{
    s.provider=await BrowserProvider.start(probe.cli,args,directory,signal,()=>{
     if(s.provider)void this.close(s).catch(()=>{});
    },extensionToken);
   }finally{extensionToken=undefined;}
   if(attached&&!await browserProfileRunning(input.channel,profileRoot,signal))
    throw browserError('BROWSER_PROFILE_NOT_RUNNING','The selected browser profile closed before attachment');
   await this.refresh(s,signal);
   if(trusted){
    const [blank]=s.tabs;
    if(s.tabs.length!==1||!blank?.current||blank.url!=='about:blank')
     throw browserError('BROWSER_TRUST_SCOPE_CHANGED','Trusted attachment must start with one new blank tab');
    await this.markDocument(s,blank,signal);
    blank.owned=true;
    await this.checkTrust(s);
   }else if(attached&&!s.tabs.some(tab=>/^https?:\/\//i.test(tab.url)))
    throw browserError('BROWSER_APPROVAL_REQUIRED','Approve an existing HTTP(S) tab in the Playwright extension');
   this.touch(s);
   return {...sessionView(s),tabs:s.tabs.map(tabView)};
  }catch(error){
   await this.close(s);
   if(s.trust?.controller.signal.aborted)
    throw browserError('BROWSER_TRUST_REVOKED','Local browser trust was revoked or replaced');
   if(trusted&&['BROWSER_APPROVAL_REQUIRED','BROWSER_ACTION_FAILED'].includes((error as {code?:string}).code??''))
    throw browserError('BROWSER_TRUST_CONNECT_FAILED','The extension did not accept the trusted connection. Check the local token and profile.');
   throw error;
  }
 }

 private touch(s:Session){
  s.idle=setTimeout(()=>{void this.close(s).catch(()=>{});},idleMs);
  s.idle.unref();
 }
 private async removeDirectory(directory:string){
  const actual=await realpath(directory).catch(error=>{if(error.code==='ENOENT')return undefined;throw error;});
  if(!actual)return;
  const rel=relative(this.root!,actual);
  if(isAbsolute(rel)||!/^session-[a-zA-Z0-9]+$/.test(rel))
   throw browserError('BROWSER_CLEANUP_FAILED','Browser session directory was outside its private root');
  await rm(actual,{recursive:true,force:true,maxRetries:5,retryDelay:150});
 }
 private close(s:Session){
  return s.closing??=Promise.resolve().then(async()=>{
   if(s.idle)clearTimeout(s.idle);
   s.trust?.stop();
   await s.provider?.close();
   await this.removeDirectory(s.directory);
  }).finally(()=>{this.sessions.delete(s.id);});
 }
 async dispose(grantId?:string){
  const selected=[...this.sessions.values()].filter(s=>grantId===undefined||s.grantId===grantId);
  await Promise.all(selected.map(s=>this.close(s)));
 }

 private async checkTrust(s:Session){
  if(!s.trust||s.trust.current()&&!s.trust.controller.signal.aborted)return;
  s.trust.controller.abort();
  await this.close(s);
  throw browserError('BROWSER_TRUST_REVOKED','Local browser trust was revoked or replaced');
 }

 private async refresh(s:Session,signal:AbortSignal,updated?:{id:string;index:number},scopedChange=false){
  await this.checkTrust(s);
  const result=await s.provider!.call('browser_tabs',{action:'list'},signal);
  const rows=tabsFromProvider(result);
  if(s.trust&&s.tabs.length&&!scopedChange&&
     (rows.length!==s.tabs.length||!rows.every(row=>{
      const old=s.tabs[row.index];
      return old&&(sameTab(old,row)||updated?.index===row.index&&old.id===updated.id);
     }))){
   await this.close(s);
   throw browserError('BROWSER_TRUST_SCOPE_CHANGED','An unverified tab change ended the trusted session');
  }
  const existing=s.tabs.find(tab=>fileTab(s,tab));
  if(existing&&rows.some(row=>row.current&&sameTab(existing,row)))
   await (s.files??=new BrowserFiles(s.directory)).observe(existing.id,result);
  const modal=Boolean(section(result,/^Modal state$/));
  const previous=s.tabs.length===1?s.tabs[0]:undefined;
  // Playwright cannot read the page title while the active document has a modal.
  const blocked=s.mode!=='attached'&&modal&&rows.length===1&&previous?.marked&&
   rows[0]!.current&&rows[0]!.title===''&&rows[0]!.url===previous.url?previous:undefined;
  const sameOtherTabs=updated&&rows.length===s.tabs.length&&rows.every(row=>
   row.index===updated.index||sameTab(s.tabs[row.index]!,row));
  s.tabs=rows.map(row=>{
   const page=blocked?{...row,title:blocked.title}:row;
   const old=blocked??s.tabs.find(t=>sameTab(t,page)||(sameOtherTabs&&updated?.id===t.id&&updated.index===row.index));
   const marked=Boolean(old?.marked&&sameTab(old,page));
   return {...page,id:old?.id??randomUUID(),marked,scriptClosable:marked&&old?.scriptClosable===true,
    owned:s.mode!=='attached'||marked&&old?.owned===true};
  });
  const current=s.tabs.find(tab=>tab.current);
  if(modal&&current?.marked)s.dialogTab=current.id;
  else delete s.dialogTab;
  return s.tabs;
 }

 private async select(s:Session,id:string,signal:AbortSignal,closing=false){
  const tabs=await this.refresh(s,signal);
  const tab=tabs.find(t=>t.id===id);
  if(!tab||tabs.filter(t=>t.title===tab.title&&t.url===tab.url).length!==1)
   throw browserError('BROWSER_TAB_STALE','The tab changed. Refresh the session tab list.');
  if(closing&&(!tab.owned||!tab.marked))
   throw browserError('BROWSER_TAB_FORBIDDEN','Close only a browser tab whose ownership can be verified');
  if(!webTab(tab.url))throw browserError('BROWSER_URL_FORBIDDEN','Page actions require an HTTP(S) tab');
  if(!tab.current){
   checkPolicy(s.mode,false);
   const current=tabsFromProvider(await s.provider!.call('browser_tabs',{action:'select',index:tab.index},signal))
     .find(row=>row.current);
   if(!current||!sameTab(tab,current))throw browserError('BROWSER_TAB_STALE','The selected tab changed during selection');
  }
  await this.markDocument(s,tab,signal);
  return tab;
 }

 private async markDocument(s:Session,tab:Tab,signal:AbortSignal,proof?:{windowName:string}|{seedTitle:string}){
  const key=JSON.stringify('DeskBeacon:'+s.id);
  const value=JSON.stringify(tab.id);
  const url=JSON.stringify(tab.url);
  const verify=proof?(('windowName' in proof)?'if(name!=='+JSON.stringify(proof.windowName)+')return null;name="";':
   'if(document.title!=='+JSON.stringify(proof.seedTitle)+')return null;'):'';
  const clearTitle=proof&&'seedTitle' in proof?'document.title="";':'';
  const assign=tab.marked?'':'if (!Object.prototype.hasOwnProperty.call(globalThis,k)) Object.defineProperty(globalThis,k,{value:'+value+'});';
  const check=await s.provider!.call('browser_evaluate',{function:'() => {if(location.href!=='+url+')return null;'+verify+
   'const k=Symbol.for('+key+');'+assign+'if(globalThis[k]!=='+value+')return null;'+clearTitle+'return history.length===1;}'},signal);
  const closable=jsonResult(check);
  if(typeof closable!=='boolean'){
   s.tabs=s.tabs.filter(row=>row.id!==tab.id);
   s.refs.clear();
   throw browserError('BROWSER_TAB_STALE','The tab document changed. Refresh the session tab list.');
  }
  tab.marked=true;
  if(fileTab(s,tab))
   await (s.files??=new BrowserFiles(s.directory)).observe(tab.id,check);
  tab.scriptClosable=closable;
  if(clearTitle)tab.title='';
 }

 private async closeTab(s:Session,tabId:string,signal:AbortSignal){
  const tab=await this.select(s,tabId,signal,s.mode==='attached');
  checkPolicy(s.mode,true);
  const expected=s.tabs.filter(row=>row.id!==tab.id);
  if(s.trust&&!expected.length)throw browserError('BROWSER_TAB_CLOSE_UNAVAILABLE','Detach to end a trusted session with one tab');
  const key=JSON.stringify('DeskBeacon:'+s.id), value=JSON.stringify(tab.id);
  // Verify ownership inside the exact document that schedules the close. The provider's
  // current tab and numeric indexes can change as other tabs are opened or closed.
  const result=await s.provider!.call('browser_evaluate',{function:'() => {const k=Symbol.for('+key+');'
   +'if(globalThis[k]!=='+value+')return false;if(history.length!==1)return "history";'
   +'setTimeout(()=>{if(globalThis[k]==='+value+')window.close();},0);return true;}'},signal,true);
  const scheduled=jsonResult(result);
  if(scheduled===false)throw browserError('BROWSER_TAB_STALE','The tab changed before it could be closed');
  if(scheduled==='history')throw browserError('BROWSER_TAB_CLOSE_UNAVAILABLE','Close this tab on the device or end its independent browser session');
  if(scheduled!==true)throw tabResultUnknown();
  try{
   const deadline=Date.now()+2000;
   do{
    await sleep(150,undefined,{signal});
    const tabs=await this.refresh(s,signal,undefined,true);
    if(expected.length===0&&tabs.length===1&&tabs[0]!.url==='about:blank'&&tab.url!=='about:blank')return tabs;
    if(tabs.length===expected.length&&expected.every((row,index)=>samePage(row,tabs[index]!)))return tabs;
   }while(Date.now()<deadline);
   throw tabResultUnknown();
  }catch{
   if(s.trust)await this.close(s);
   throw tabResultUnknown();
  }
 }

 private async newTab(s:Session,input:Input,signal:AbortSignal){
  const before=await this.refresh(s,signal);
  if(before.length>=browserTabLimit)throw browserError('BROWSER_TAB_LIMIT','Close an owned tab before creating another');
  checkPolicy(s.mode,true);
  s.refs.clear();
  // The provider navigates the Page returned by newTab, so the seed cannot be written
  // into a different current tab. This fixed bootstrap contains no Agent input and
  // creates a distinguishable blank document without adding a back-history entry.
  const seedTitle='DeskBeacon-'+randomUUID();
  const bootstrap='javascript:'+JSON.stringify('<!doctype html><title>'+seedTitle+'</title>');
  try{await s.provider!.call('browser_tabs',{action:'new',url:bootstrap},signal,true);}catch(error){
   // Chromium may report the javascript-URL navigation as aborted after installing
   // its document. In that case the independent seed check below decides the result.
   if((error as {code?:string}).code!=='BROWSER_ACTION_FAILED')throw error;
  }
  try{
   const deadline=Date.now()+2500;
   do{
    const tabs=await this.refresh(s,signal,undefined,true);
    const created=tabs[before.length];
    if(!created?.current||created.url!=='about:blank'||tabs.length!==before.length+1||
     !before.every((row,index)=>sameTab(row,tabs[index]!)))throw tabResultUnknown();
    if(created.title===seedTitle){
     await this.markDocument(s,created,signal,{seedTitle});
     if(!input.url){created.owned=true;return tabs;}
     return await this.navigateNewTab(s,created,input.url,signal);
    }
    if(created.title!=='')throw tabResultUnknown();
    await sleep(125,undefined,{signal});
   }while(Date.now()<deadline);
   throw tabResultUnknown();
  }catch{
   if(s.trust)await this.close(s);
   throw tabResultUnknown();
  }
 }

 private async navigateNewTab(s:Session,tab:Tab,url:string,signal:AbortSignal){
  checkPolicy(s.mode,true);
  const key=JSON.stringify('DeskBeacon:'+s.id),value=JSON.stringify(tab.id),destination=JSON.stringify(url);
  const proof='DeskBeacon:'+randomUUID();
  // Replacing the initial blank document keeps the new tab browser-script closable.
  // The transient name verifies the same browsing context across that document change.
  const result=await s.provider!.call('browser_evaluate',{function:'() => {const k=Symbol.for('+key+');'
   +'if(globalThis[k]!=='+value+'||location.href!=="about:blank"||name!=="")return false;'
   +'setTimeout(()=>{if(globalThis[k]==='+value+'&&location.href==="about:blank"&&name===""){'
   +'name='+JSON.stringify(proof)+';location.replace('+destination+');}},0);return true;}'},signal,true);
  if(jsonResult(result)!==true)throw tabResultUnknown();
  const deadline=Date.now()+15000;
  do{
   await sleep(150,undefined,{signal});
   const tabs=await this.refresh(s,signal,s.trust?{id:tab.id,index:tab.index}:undefined);
   const current=tabs.find(row=>row.current&&row.index===tab.index);
   if(!current)throw tabResultUnknown();
   if(/^https?:\/\//i.test(current.url)){
    if(tabs.filter(row=>samePage(row,current)).length!==1)throw tabResultUnknown();
    await this.markDocument(s,current,signal,{windowName:proof});
    current.owned=true;
    return tabs;
   }
  }while(Date.now()<deadline);
  throw tabResultUnknown();
 }

 private async takeSnapshot(s:Session,tab:Tab,input:Input,signal:AbortSignal){
  const snapshot=await s.provider!.call('browser_snapshot',{depth:input.depth??12},signal);
  if(fileTab(s,tab))
   await (s.files??=new BrowserFiles(s.directory)).observe(tab.id,snapshot);
  const body=section(snapshot,/^Snapshot(?: r\d+)?$/).replace(/^\x60{3}[^\n]*\n|\n\x60{3}$/g,'');
  if(!body)throw browserError('BROWSER_RESULT_INVALID','Playwright did not provide a page snapshot');
  s.refs.clear();
  const max=input.maxChars??20000;
  const page=boundedText(body,max);
  const handleMap=new Map<string,string>();
  const text=page.text.replace(/\[ref=((?:f\d+)?e\d+)\]/g,(_,native:string)=>{
   let id=handleMap.get(native);
   if(!id){id='br-'+randomUUID();handleMap.set(native,id);s.refs.set(id,{tabId:tab.id,native});}
   return '[ref='+id+']';
  });
  return {...boundedText(text,max),snapshotId:randomUUID(),truncated:page.truncated||Buffer.byteLength(text)>max};
 }
 private ownedRef(s:Session,tab:Tab,ref:string){
  const resolved=s.refs.get(ref);
  if(!resolved||resolved.tabId!==tab.id)throw browserError('BROWSER_REF_STALE','Refresh the snapshot on the owned tab before using a ref');
  return resolved.native;
 }

 private async executeInSession(s:Session,tool:string,input:Input,signal:AbortSignal):Promise<Record<string,unknown>>{
  const provider=s.provider!;
  if(tool==='browser_session'){
   if(s.mode==='attached'&&input.action==='close')
     throw browserError('BROWSER_DETACH_REQUIRED','Detach from the attached session to preserve existing tabs');
   await this.close(s);
   return {sessionId:s.id,state:input.action==='detach'?'detached':'closed'};
  }
  if(tool==='browser_dialog'){
   if(s.mode!=='headless')throw browserError('BROWSER_DIALOG_TARGET_UNVERIFIED','Handle dialogs in the visible browser on this device');
   const tabs=await this.refresh(s,signal);
   if(tabs.length!==1||tabs[0]!.id!==input.tabId)
    throw browserError('BROWSER_DIALOG_TARGET_UNVERIFIED','Dialog handling requires a single matching tab in an isolated browser');
   if(s.dialogTab!==input.tabId)throw browserError('BROWSER_DIALOG_NOT_FOUND','There is no recorded dialog for this tab');
   checkPolicy(s.mode,true);
   await provider.call('browser_handle_dialog',{accept:input.accept,
    ...(input.promptText!==undefined&&{promptText:input.promptText})},signal,true);
   delete s.dialogTab;
   return {tabId:input.tabId,disposition:{delivery:'delivered_unverified',retry:'unsafe'}};
  }
  if(tool==='browser_tabs'&&input.action==='list')return {tabs:(await this.refresh(s,signal)).map(tabView)};
  if(s.dialogTab){
   await this.refresh(s,signal);
   if(s.dialogTab)throw browserError('BROWSER_DIALOG_PENDING','Handle the pending browser dialog before continuing');
  }
  if(tool==='browser_tabs'){
   if(input.action==='new')return {tabs:(await this.newTab(s,input,signal)).map(tabView)};
   if(input.action==='close'){
    s.refs.clear();
    return {tabs:(await this.closeTab(s,input.tabId,signal)).map(tabView)};
   }
   await this.select(s,input.tabId,signal);
   s.refs.clear();
   return {tabs:(await this.refresh(s,signal)).map(tabView)};
  }
  const tab=await this.select(s,input.tabId,signal);
  switch(tool){
   case 'browser_files': return this.fileAction(s,tab,input,signal);
   case 'browser_snapshot': return this.takeSnapshot(s,tab,input,signal);
   case 'browser_find': {
    const snapshot=await this.takeSnapshot(s,tab,input,signal);
    const search=input.text.toLowerCase();
    const matches=snapshot.text.split('\n').filter(line=>line.toLowerCase().includes(search)).slice(0,input.limit);
    return {snapshotId:snapshot.snapshotId,matches,truncated:snapshot.truncated||matches.length===input.limit};
   }
   case 'browser_read': {
    const target=this.ownedRef(s,tab,input.ref);
    const result=await provider.call('browser_evaluate',{target,function:'element => ({text:element.innerText ?? element.textContent,role:element.getAttribute("role"),checked:element.checked})'},signal);
    return boundedText(JSON.stringify(jsonResult(result)),input.maxChars);
   }
   case 'browser_screenshot': return this.screenshot(s,input,signal);
   case 'browser_wait': {
    const args=input.condition==='delay'?{time:input.milliseconds/1000}:
      input.condition==='text'?{text:input.text}:{textGone:input.text};
    await provider.call('browser_wait_for',args,signal);
    return {completed:true};
   }
   default: return this.mutate(s,tab,tool,input,signal);
  }
 }

 private async mutate(s:Session,tab:Tab,tool:string,input:Input,signal:AbortSignal){
  const provider=s.provider!;
  if(s.trust&&tool==='browser_navigate'&&input.action==='goto'&&tab.url==='about:blank'){
   try{
    const tabs=await this.navigateNewTab(s,tab,input.url,signal);
    return {tabId:tab.id,tabs:tabs.map(tabView),disposition:{delivery:'delivered_unverified',retry:'unsafe'}};
   }catch(error){
    await this.close(s);
    throw error;
   }
  }
  let args:Record<string,unknown>={};
  let command:string;
  if(tool==='browser_navigate'){
   command={goto:'browser_navigate',back:'browser_navigate_back',forward:'browser_evaluate',reload:'browser_evaluate'}[String(input.action)]!;
   args=input.action==='goto'?{url:input.url}:input.action==='back'?{}:
    {function:input.action==='forward'?'() => { setTimeout(() => history.forward(),0); }':
     '() => { setTimeout(() => location.reload(),0); }'};
  }else if(tool==='browser_evaluate'){
   command='browser_evaluate';args={function:input.expression};
  }else if(tool==='browser_interact'){
   const native=input.ref?this.ownedRef(s,tab,input.ref):undefined;
   const target=native?{target:native}:{};
   switch(input.action){
    case 'click': command='browser_click';args={...target,button:input.button,doubleClick:input.doubleClick};break;
    case 'fill':
    case 'type': command='browser_type';args={...target,text:input.text,slowly:input.action==='type'};break;
    case 'press': command='browser_press_key';args={key:input.key};break;
    case 'hover': command='browser_hover';args=target;break;
    case 'select': command='browser_select_option';args={...target,values:input.values};break;
    case 'scroll': command='browser_evaluate';args={function:'() => { window.scrollBy('+input.deltaX+','+input.deltaY+'); return {x:scrollX,y:scrollY}; }'};break;
    case 'check': {
     command='browser_evaluate';
     const checked=input.checked===true;
     args={...target,function:'el => { if (el.type !== "checkbox" && el.type !== "radio") throw Error("Expected a checkable control");'+
      ' if (el.checked !== '+checked+') el.click(); return {checked:el.checked}; }'};
     break;
    }
    default: throw browserError('UNSUPPORTED_TOOL','The browser interaction is unsupported');
   }
  }else throw browserError('UNSUPPORTED_TOOL','The browser tool is unsupported');
  checkPolicy(s.mode,true);
  s.refs.clear();
  const result=await provider.call(command,args,signal,true);
  if(fileTab(s,tab))
   await (s.files??=new BrowserFiles(s.directory)).observe(tab.id,result);
  const dialogPending=Boolean(section(result,/^Modal state$/));
  if(dialogPending)s.dialogTab=tab.id;
  let tabs:ReturnType<typeof tabView>[]|undefined;
  if(!signal.aborted&&!dialogPending){
   try{tabs=(await this.refresh(s,signal,{id:tab.id,index:tab.index})).map(tabView);}catch{/* Preserve the delivered result. */}
  }
  return {tabId:tab.id,...boundedText(JSON.stringify(jsonResult(result)),input.maxChars??2000),
   ...(tabs&&{tabs}),...(dialogPending&&{dialogPending:true}),
   disposition:{delivery:'delivered_unverified',retry:'unsafe'}};
 }

 private async fileAction(s:Session,tab:Tab,input:Input,signal:AbortSignal){
  if(!fileTab(s,tab)||(input.action==='upload'&&s.tabs.length!==1))
   throw browserError('BROWSER_FILE_MODE_UNAVAILABLE','Use a single HTTP(S) tab in a dedicated headless session');
  const files=s.files??=new BrowserFiles(s.directory);
  const provider=s.provider!;
  try{
   if(input.action==='list_downloads'){
    const result=await provider.call('browser_snapshot',{depth:1},signal);
    await files.observe(tab.id,result);
    return files.list(tab.id);
   }
   if(input.action==='save_download'){
    checkPolicy(s.mode,true);
    return await files.save(tab.id,input.downloadId,input.targetPath,input.overwrite,input.sha256,signal);
   }
   const target=this.ownedRef(s,tab,input.ref);
   const file=await files.prepareUpload(input.path,signal);
   const current=await this.select(s,tab.id,signal);
   if(s.tabs.length!==1||current.url!==tab.url)
    throw browserError('BROWSER_TAB_STALE','The upload target changed');
   checkPolicy(s.mode,true);
   s.refs.clear();
   const chooser=await provider.call('browser_click',{target},signal,true);
   if(!/File chooser/i.test(section(chooser,/^Modal state$/)))
    throw browserError('BROWSER_FILE_CHOOSER_UNAVAILABLE','The selected control did not open a file chooser',true);
   checkPolicy(s.mode,true);
   await provider.call('browser_file_upload',{paths:[file.stagedPath]},signal,true);
   return { tabId:tab.id, sizeBytes:file.sizeBytes, sha256:file.sha256,
    disposition:{delivery:'delivered_unverified',retry:'unsafe'} };
  }catch(error){
   if(error instanceof DownloadError)
    throw browserError(error.code,'The device could not access the selected file or destination');
   if(signal.aborted)throw browserInterrupt(signal,input.action==='upload');
   if(typeof (error as {code?:string}).code==='string' && (error as {code:string}).code.startsWith('BROWSER_'))throw error;
   throw browserError('BROWSER_FILE_UNAVAILABLE','The device could not access the selected file or destination');
  }
 }

 private async screenshot(s:Session,input:Input,signal:AbortSignal){
  const name=randomUUID()+'.'+input.format;
  const path=join(s.directory,name);
  try{
   const result=await s.provider!.call('browser_take_screenshot',{scale:'css',filename:name,type:input.format},signal);
   const block=result.content.find(item=>item.type==='image');
   if(!block&&(await stat(path)).size>8*1024*1024)
    throw browserError('BROWSER_OUTPUT_LIMIT','Screenshot exceeded the local image limit');
   const bytes=block?.type==='image'?Buffer.from(block.data,'base64'):await readFile(path);
   const {default:sharp}=await import('sharp');
   let width=input.maxWidth,height=input.maxHeight;
   for(let attempt=0;attempt<8;attempt++){
    if(signal.aborted)throw browserInterrupt(signal);
    const scaled=sharp(bytes).resize({width,height,fit:'inside',withoutEnlargement:true});
    const output=await (input.format==='png'?scaled.png():scaled.jpeg({quality:75})).toBuffer({resolveWithObject:true});
    if(output.data.length<=imageBudget)return {base64:output.data.toString('base64'),
      mimeType:input.format==='png'?'image/png':'image/jpeg',width:output.info.width,height:output.info.height,
      sizeBytes:output.data.length};
    width=Math.floor(width*0.75);height=Math.floor(height*0.75);
   }
   throw browserError('BROWSER_OUTPUT_LIMIT','Screenshot could not fit the MCP image budget');
  }finally{await unlink(path).catch(()=>{});}
 }
}
