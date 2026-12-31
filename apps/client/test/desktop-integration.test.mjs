import test from 'node:test';
import assert from 'node:assert/strict';
import {checkDesktopPlatform} from '../dist/desktop/platform.js';
import {executeDesktopTool} from '../dist/desktop/adapter.js';
import {toolInputSchemas} from '@deskbeacon/protocol';

test('native desktop platforms have explicit compatibility boundaries',()=>{
  for(const [os,arch] of [['win32','x64'],['win32','arm64'],['darwin','x64'],['darwin','arm64']]){
    assert.equal(checkDesktopPlatform(os,arch,{}).supported,true);
  }
  assert.equal(checkDesktopPlatform('android','arm64',{}).supported,false);
  assert.equal(checkDesktopPlatform('linux','x64',{PREFIX:'/data/data/com.termux/files/usr'},'2.39').supported,false);
  assert.equal(checkDesktopPlatform('linux','x64',{},'2.34').supported,false);
  assert.equal(checkDesktopPlatform('linux','x64',{},'').supported,false);
  assert.equal(checkDesktopPlatform('linux','x64',{},'2.35').supported,true);
  assert.equal(checkDesktopPlatform('freebsd','x64',{}).supported,false);
  assert.equal(checkDesktopPlatform('win32','ia32',{}).supported,false);
});

test('desktop tool schemas validate target refs and mode without accepting arbitrary fields',()=>{
  const input={deviceId:'device',refId:'@s123abc:e5'};
  assert.equal(toolInputSchemas.desktop_click.safeParse(input).success,true);
  assert.equal(toolInputSchemas.desktop_click.safeParse({...input,refId:'@e5'}).success,false);
  assert.equal(toolInputSchemas.desktop_click.safeParse({...input,interactionMode:'unsupported'}).success,false);
  assert.equal(toolInputSchemas.desktop_snapshot.safeParse({deviceId:'device',rootRef:'@s123abc:e5',surface:'menu'}).success,false);
  assert.equal(toolInputSchemas.desktop_input.safeParse({...input,action:'type'}).success,false);
  assert.equal(toolInputSchemas.desktop_input.safeParse({...input,action:'clear',text:'secret'}).success,false);
});

test('desktop defaults allow headed operations and display cursors while respecting explicit overrides',async()=>{
  const {DEFAULT_DESKTOP_MODE,DEFAULT_DESKTOP_CURSOR,normalizeDesktopMode,normalizeDesktopCursor}=
    await import('../dist/desktop/defaults.js');
  const {requireDesktopPermission,desktopPolicy}=await import('../dist/desktop/policy.js');
  assert.equal(DEFAULT_DESKTOP_MODE,'headed_allowed');
  assert.equal(DEFAULT_DESKTOP_CURSOR,true);
  assert.equal(normalizeDesktopMode(undefined),'headed_allowed');
  assert.equal(normalizeDesktopCursor(undefined),true);
  assert.equal(normalizeDesktopMode('headless_only'),'headless_only');
  assert.equal(normalizeDesktopMode('observe_only'),'observe_only');
  assert.equal(normalizeDesktopCursor(false),false);
  assert.doesNotThrow(()=>requireDesktopPermission('desktop_click',{interactionMode:'headed'},
    {mode:DEFAULT_DESKTOP_MODE,cursor:DEFAULT_DESKTOP_CURSOR}));
  assert.throws(()=>requireDesktopPermission('desktop_click',{interactionMode:'headed'},
    {mode:'headless_only',cursor:false}),e=>e.code==='DESKTOP_POLICY_DENIED');
  const effective=desktopPolicy();
  assert.ok(['headed_allowed','headless_only','observe_only'].includes(effective.mode));
});

test('all fourteen Desktop tools are registered with bounded, action-specific inputs',()=>{
 const names=['desktop_status','desktop_list','desktop_snapshot','desktop_find','desktop_get',
 'desktop_click','desktop_input','desktop_wait','desktop_control','desktop_press',
 'desktop_pointer','desktop_app','desktop_window','desktop_session'];
 for(const name of names)assert.ok(name in toolInputSchemas,name);
 const deviceId='device';
 assert.equal(toolInputSchemas.desktop_control.safeParse({deviceId,refId:'@s123:e1',action:'select'}).success,false);
 assert.equal(toolInputSchemas.desktop_control.safeParse({deviceId,refId:'@s123:e1',action:'check',value:'secret'}).success,false);
 assert.equal(toolInputSchemas.desktop_press.safeParse({deviceId,key:'ctrl+s'}).success,false);
 assert.equal(toolInputSchemas.desktop_press.safeParse({deviceId,key:'ctrl+s',interactionMode:'headed'}).success,true);
 assert.equal(toolInputSchemas.desktop_pointer.safeParse({deviceId,action:'click',interactionMode:'headed'}).success,false);
 assert.equal(toolInputSchemas.desktop_pointer.safeParse({deviceId,action:'click',x:20,y:30,interactionMode:'headed'}).success,true);
 assert.equal(toolInputSchemas.desktop_app.safeParse({deviceId,action:'launch',app:'Notepad.exe',activate:true}).success,false);
 assert.equal(toolInputSchemas.desktop_app.safeParse({deviceId,action:'launch',app:'Notepad.exe',activate:true,interactionMode:'headed'}).success,true);
 assert.equal(toolInputSchemas.desktop_window.safeParse({deviceId,action:'focus',windowId:'w-1'}).success,false);
 assert.equal(toolInputSchemas.desktop_window.safeParse({deviceId,action:'focus',windowId:'w-1',interactionMode:'headed'}).success,true);
 assert.equal(toolInputSchemas.desktop_session.safeParse({deviceId,action:'end'}).success,false);
 assert.equal(toolInputSchemas.desktop_session.safeParse({deviceId,action:'start',multiAgent:true}).success,false);
 assert.equal(toolInputSchemas.screen_capture.safeParse({deviceId,monitor:0}).success,true);
 assert.equal(toolInputSchemas.screen_capture.safeParse({deviceId,target:'window'}).success,false);
 assert.equal(toolInputSchemas.screen_capture.safeParse({deviceId,target:'window',windowId:'w-1'}).success,true);
 assert.equal(toolInputSchemas.screen_capture.safeParse({deviceId,target:'app',app:'Notepad.exe'}).success,true);
});

test('device-local policy rejects forbidden desktop actions before invoking native code',async()=>{
 const {requireDesktopPermission}=await import('../dist/desktop/policy.js');
 const observe={mode:'observe_only',cursor:false};
 const headless={mode:'headless_only',cursor:false};
 const headed={mode:'headed_allowed',cursor:false};
 assert.doesNotThrow(()=>requireDesktopPermission('desktop_snapshot',{},observe));
 assert.throws(()=>requireDesktopPermission('desktop_click',{refId:'@s123:e1'},observe),
   e=>e.code==='DESKTOP_POLICY_DENIED');
 assert.doesNotThrow(()=>requireDesktopPermission('desktop_click',{refId:'@s123:e1'},headless));
 assert.throws(()=>requireDesktopPermission('desktop_press',{key:'ctrl+s',interactionMode:'headed'},headless),
   e=>e.code==='DESKTOP_POLICY_DENIED');
 assert.doesNotThrow(()=>requireDesktopPermission('desktop_press',{key:'ctrl+s',interactionMode:'headed'},headed));
 assert.throws(()=>requireDesktopPermission('desktop_session',{action:'start',cursor:true},headed),
   e=>e.code==='DESKTOP_POLICY_DENIED');
});

test('cancelled native operation refuses before binary discovery',async()=>{
 const {runNative}=await import('../dist/desktop/adapter.js');
 const controller=new AbortController();controller.abort();
 await assert.rejects(runNative('snapshot',[],1000,1024,controller.signal),
    e=>e.code==='DESKTOP_CANCELLED'&&e.partialResult?.disposition?.delivery==='not_delivered');
});

test('desktop cancellation, deadline and output cap tear down the managed process tree',async t=>{
 const {runDesktopProcess}=await import('../dist/desktop/native-process.js');
 if(process.platform==='win32'){
  const {resolveWindowsJobBinary}=await import('../dist/process.js');
  try{resolveWindowsJobBinary();}catch{return t.skip('Windows Job helper is not built');}
 }
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {setTimeout:delay}=await import('node:timers/promises');
 const root=await mkdtemp(join(tmpdir(),'deskbeacon-managed-desktop-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const heartbeat=[
  'const {appendFileSync}=require("node:fs");',
  'const tick=()=>appendFileSync(process.argv[1],".");',
  'tick();setInterval(tick,25);',
 ].join('');
 const provider=[
  'const {spawn}=require("node:child_process");',
  'const child=spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{stdio:"ignore"});',
  'if(process.argv[3]==="output")setTimeout(()=>process.stdout.write("x".repeat(8192)),1200);',
  'setInterval(()=>{},1000);',
 ].join('');
 for(const [mode,code] of [
  ['cancel','DESKTOP_CANCELLED'],['deadline','DESKTOP_TIMEOUT'],['output','DESKTOP_OUTPUT_LIMIT'],
 ]){
  const file=join(root,mode);
  const controller=new AbortController();
  const signal=mode==='deadline'?AbortSignal.timeout(1800):controller.signal;
  const result=runDesktopProcess(process.execPath,['-e',provider,heartbeat,file,mode],process.env,signal,2048);
  const failure=assert.rejects(result,error=>error.code===code&&error.partialResult?.disposition?.retry==='unsafe');
  try{
   if(mode==='cancel'){
    const start=Date.now();
    while(Date.now()-start<1500&&!(await readFile(file).catch(()=>null)))await delay(25);
    controller.abort();
   }
   await failure;
   const stopped=await readFile(file,'utf8');
   assert.ok(stopped.length>0,'descendant must have run before the interruption');
   await delay(150);
   assert.equal(await readFile(file,'utf8'),stopped,'descendant kept writing after the result');
  }finally{controller.abort();}
 }
 if(process.platform==='win32'){
  const text='桌面'.repeat(5000);
  const result=await runDesktopProcess(process.execPath,['-e','console.log(process.argv[1])',text],
    process.env,AbortSignal.timeout(5000),65536);
  assert.equal(result.exitCode,0,result.stderr);
  assert.equal(result.stdout.trim(),text);
 }
});

test('journal does not persist Desktop input text, accessible values or screenshot bytes',async()=>{
 const {RecordJournal}=await import('../dist/record-journal.js');
 const {mkdtempSync,readFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'deskbeacon-desktop-journal-'));
 try{
  const journal=new RecordJournal(root);
  const desktop=journal.start('desktop-unit-input','desktop_input',{deviceId:'d',action:'set_value',refId:'@s123:e2',text:'SECRET_INPUT_TEST'});
  journal.finish('desktop-unit-input',{ok:true,command:'set-value',data:{value:'SECRET_VALUE_TEST',disposition:{delivery:'delivered_verified'}}},'completed');
  const snap=journal.start('desktop-unit-snapshot','desktop_snapshot',{deviceId:'d',name:'private'});
  journal.finish('desktop-unit-snapshot',{ok:true,command:'snapshot',data:{snapshot_id:'s123',ref_count:1,tree:{name:'SECRET_UI_TEST'}}},'completed');
  const shot=journal.start('desktop-unit-shot','screen_capture',{deviceId:'d',target:'window',windowId:'w-1'});
  journal.finish('desktop-unit-shot',{base64:'SECRET_BASE64_TEST',mimeType:'image/jpeg',width:22,height:22,sizeBytes:100},'completed');
  const contents=[desktop,snap,shot].map(p=>readFileSync(journal.path(p),'utf8')).join('\n');
  for(const secret of ['SECRET_INPUT_TEST','SECRET_VALUE_TEST','SECRET_UI_TEST','SECRET_BASE64_TEST'])
    assert.ok(!contents.includes(secret),secret);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('region screenshot maps x/y to Sharp left/top without mutating the public rectangle',async()=>{
 const {sharpRegion}=await import('../dist/system.js');
 const rect={x:152,y:207,width:460,height:235};
 assert.deepEqual(sharpRegion(rect),{left:152,top:207,width:460,height:235});
 assert.deepEqual(rect,{x:152,y:207,width:460,height:235});
});

test('packaged Windows app aliases and titlebar close-button selection are unambiguous',async()=>{
 const {matchesApp,closeButton}=await import('../dist/desktop/adapter.js');
 assert.equal(matchesApp('CalculatorApp.exe','CalculatorApp.exe'),true);
 if(process.platform==='win32'){
  assert.equal(matchesApp('calc','CalculatorApp.exe'),true);
  assert.equal(matchesApp('calculator','CalculatorApp.exe'),true);
 }
 assert.equal(matchesApp('notepad','CalculatorApp.exe'),false);
 const titlebar={role:'group',native_id:{kind:'automation_id',value:'TitleBar'},
  children:[
   {role:'button',name:'关闭 计算器',ref_id:'@s123:e4'},
   {role:'button',name:'最大化 计算器',ref_id:'@s123:e3'}
  ]};
 assert.equal(closeButton({role:'window',children:[titlebar]}),'@s123:e4');
 assert.equal(closeButton({role:'window',children:[titlebar,
  {role:'group',children:[{role:'button',name:'关闭 计算器',ref_id:'@s123:e44'}]}]}),'@s123:e4');
 assert.equal(closeButton({role:'window',children:[titlebar,titlebar]}),undefined);
 assert.equal(closeButton({role:'window',children:[{role:'button',name:'清除全部',ref_id:'@s123:e10'}]}),undefined);
});


test('refs are bound to the OAuth grant and session, never just the native --agent-id',async()=>{
 const {DesktopRefOwnership}=await import('../dist/desktop/ref-ownership.js');
 let timestamp=1000;
 const registry=new DesktopRefOwnership(()=>timestamp);
 const result={ok:true,data:{snapshot_id:'sOwn123',tree:{children:[{ref_id:'@sOwn123:e1',role:'button'}]}}};
 registry.remember(result,'agent-A','shared-session');
 assert.doesNotThrow(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-A','shared-session'));
 for(const key of ['refId','rootRef','fromRef','toRef']){
  assert.throws(()=>registry.assertInputs({[key]:'@sOwn123:e1'},'agent-B','shared-session'),
   e=>e.code==='DESKTOP_REF_FORBIDDEN'&&e.partialResult?.disposition?.delivery==='not_delivered',key);
 }
 // Grant-only preflight must reject foreign refs before starting a native cursor session.
 assert.doesNotThrow(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-A'));
 assert.throws(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-B'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
 assert.throws(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-A','different-session'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
 assert.throws(()=>registry.assertInputs({refId:'@sGuessed:e42'},'agent-A','shared-session'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
 registry.remember(result,'agent-B','shared-session'); // collisions must not transfer ownership
 assert.throws(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-B','shared-session'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
 timestamp+=2*60*60*1000+1;
 assert.throws(()=>registry.assertInputs({refId:'@sOwn123:e1'},'agent-A','shared-session'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
});

test('find refs can be adopted safely but unverified/failed results cannot register refs',async()=>{
 const {DesktopRefOwnership}=await import('../dist/desktop/ref-ownership.js');
 const r=new DesktopRefOwnership();
 r.remember({ok:true,data:{matches:[{ref_id:'@sFind123:e7'}]}},'agent-A','session-A');
 assert.doesNotThrow(()=>r.assertInputs({refId:'@sFind123:e7'},'agent-A','session-A'));
 r.remember({ok:false,data:{snapshot_id:'sFailure7',tree:{ref_id:'@sFailure7:e1'}}},'agent-A','session-A');
 assert.throws(()=>r.assertInputs({refId:'@sFailure7:e1'},'agent-A','session-A'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
 r.clearSession('session-A');
 assert.throws(()=>r.assertInputs({refId:'@sFind123:e7'},'agent-A','session-A'),
  e=>e.code==='DESKTOP_REF_FORBIDDEN');
});

test('text verification accepts only explicit Notepad EOL normalization, never inserted content',async()=>{
 const {compareDesktopText}=await import('../dist/desktop/text-verification.js');
 assert.deepEqual(compareDesktopText('hello','hello'),
  {equivalent:true,exact:true,eolNormalized:false,trailingNewlineDropped:false});
 assert.deepEqual(compareDesktopText('first\nsecond\n','first\rsecond'),
  {equivalent:true,exact:false,eolNormalized:true,trailingNewlineDropped:true});
 assert.equal(compareDesktopText('first\nsecond\n','first\rsecond\r').equivalent,true);
 assert.equal(compareDesktopText('hello','MULLhello').equivalent,false);
 assert.equal(compareDesktopText('first\nsecond\n','first\rseco').equivalent,false);
 assert.equal(compareDesktopText('first\nsecond\n\n','first\rsecond').equivalent,false);
 assert.equal(compareDesktopText('hello   ','hello').equivalent,false);
});

test('desktop app arguments accept bounded file paths and deny arguments on close',()=>{
 const deviceId='device';
 const valid=toolInputSchemas.desktop_app.safeParse({
  deviceId,app:'notepad',action:'launch',
  launchArgs:['C:\\Temp\\report.txt','--custom-value'],workingDirectory:'C:\\Temp'});
 assert.equal(valid.success,true);
 assert.equal(toolInputSchemas.desktop_app.safeParse({
  deviceId,app:'notepad',action:'close',launchArgs:['C:\\Temp\\report.txt']}).success,false);
 assert.equal(toolInputSchemas.desktop_app.safeParse({
  deviceId,app:'notepad',action:'launch',launchArgs:Array(33).fill('x')}).success,false);
});

test('native executable resolves both nested npm releases and development layout',async()=>{
 const {resolveDesktopBinary}=await import('../dist/desktop/executable.js');
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {pathToFileURL}=await import('node:url');
 const root=mkdtempSync(join(tmpdir(),'deskbeacon-native-layout-'));
 const binary='agent-desktop-win32-x64.exe';
 try{
  const installed=join(root,'node_modules','deskbeacon');
  const nested=join(installed,'node_modules','agent-desktop','bin',binary);
  const globalSibling=join(root,'node_modules','agent-desktop','bin',binary);
  mkdirSync(join(installed,'node_modules','agent-desktop','bin'),{recursive:true});
  mkdirSync(join(root,'node_modules','agent-desktop','bin'),{recursive:true});
  writeFileSync(nested,'nested');writeFileSync(globalSibling,'global');
  assert.equal(resolveDesktopBinary(binary,pathToFileURL(join(installed,'cli.js')).href),nested,
    'bundled cli.js must prefer deskbeacon/node_modules, not the npm global parent');
  const dev=join(root,'workspace','apps','client');
  const devNative=join(dev,'node_modules','agent-desktop','bin',binary);
  mkdirSync(join(dev,'node_modules','agent-desktop','bin'),{recursive:true});
  writeFileSync(devNative,'development');
  assert.equal(resolveDesktopBinary(binary,pathToFileURL(join(dev,'dist','desktop','executable.js')).href),devNative);
  assert.throws(()=>resolveDesktopBinary('agent-desktop-missing.exe',pathToFileURL(join(installed,'cli.js')).href),
    /DESKTOP_EXECUTABLE_UNAVAILABLE/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('set_value never treats a native accessibility value as verified application content',async()=>{
 const {unverifiedTextCommit}=await import('../dist/desktop/adapter.js');
 const native={ok:true,command:'set-value',data:{
  disposition:{delivery:'delivered_verified',retry:'safe'},
  post_state:{value:'looks saved'},
  details:{applicationCommit:'not_verified'}
 }};
 const result=unverifiedTextCommit(native);
 assert.equal(result.ok,true);
 assert.equal(result.data.post_state.value,'looks saved');
 assert.equal(result.data.disposition.delivery,'delivered_unverified');
 assert.equal(result.data.disposition.retry,'unsafe');
 assert.equal(result.data.details.applicationCommit,'not_verified');
 assert.match(result.data.warning,/not verified/);
 assert.equal(native.data.disposition.delivery,'delivered_verified','upstream result must remain immutable');
});
