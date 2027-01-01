import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForegroundPool } from '../dist/foreground-pool.js';

const data=mkdtempSync(join(tmpdir(),'deskbeacon-browser-test-'));
process.env.DESKBEACON_DATA_DIR=data;
const { BrowserAdapter }=await import('../dist/browser/adapter.js');
const { BrowserProvider }=await import('../dist/browser/provider.js');
const { saveConfig }=await import('../dist/config-store.js');
const { loadBrowserTrust, removeBrowserTrust, saveBrowserTrust, trustSubject, trustTarget }=await import('../dist/browser/trust.js');
after(()=>rmSync(data,{recursive:true,force:true}));

const tab={id:'owned-tab',index:0,current:true,title:'Fixture',url:'https://browser.test/',marked:true,owned:true,scriptClosable:true};
const tabsResult=tabs=>({content:[{type:'text',text:'### Result\n'+tabs.map(row=>
  `- ${row.index}:${row.current?' (current)':''} [${row.title}](${row.url})`).join('\n')}]});
const result=value=>({content:[{type:'text',text:'### Result\n'+JSON.stringify(value)}]});

test('a Windows trust record is protected and bound to its exact Agent and profile', {skip:process.platform!=='win32'}, async t=>{
  const root=join(data,'synthetic-profile-root');
  mkdirSync(join(root,'Default'),{recursive:true});
  process.env.DESKBEACON_BROWSER_USER_DATA_DIR=root;
  t.after(()=>delete process.env.DESKBEACON_BROWSER_USER_DATA_DIR);
  const subject=trustSubject('https://worker.test','device','first-grant');
  const target=trustTarget(subject,'msedge','Default');
  assert.notEqual(subject,trustSubject('https://another.test','device','first-grant'));
  const wrongGrant=trustTarget(trustSubject('https://worker.test','device','other-grant'),'msedge','Default');
  const token='fixture-plaintext-must-not-be-persisted';
  const signal=AbortSignal.timeout(20000);
  await saveBrowserTrust(target,token);
  const vault=join(data,'browser-trust');
  const [sealed]=readdirSync(vault);
  assert.ok(sealed.endsWith('.dpapi'));
  assert.ok(!readFileSync(join(vault,sealed)).includes(token));
  const loaded=await loadBrowserTrust(target,signal);
  assert.equal(loaded.token,token);
  await assert.rejects(loadBrowserTrust(wrongGrant,signal),/BROWSER_TRUST_NOT_CONFIGURED/);
  renameSync(join(root,'Default'),join(root,'original'));
  mkdirSync(join(root,'Default'));
  await assert.rejects(loadBrowserTrust(target,signal),/BROWSER_TRUST_PROFILE_INVALID/);
  const monitored=Promise.withResolvers();
  const stop=loaded.monitor(monitored.resolve);
  t.after(stop);
  assert.equal(await removeBrowserTrust(target),true);
  let timer;
  try{
    await Promise.race([monitored.promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Trust revocation watch did not fire')),4000);
    })]);
  }finally{clearTimeout(timer);}
  assert.equal(loaded.current(),false);
});

function policy(desktopMode){
  saveConfig({url:'https://worker.test',deviceId:'device',clientId:'fixture',deviceName:'fixture',
    accessToken:'fixture-only',desktopMode});
}

function fixture(t,mode,call){
  policy('headed_allowed');
  const adapter=new BrowserAdapter();
  const session={id:'session',grantId:'grant',mode,profile:'ephemeral',tabs:[{...tab}],
    provider:{call},busy:new ForegroundPool(1,1),refs:new Map()};
  adapter.sessions.set(session.id,session);
  t.after(()=>clearTimeout(session.idle));
  const run=(tool,args)=>adapter.execute(tool,{sessionId:session.id,tabId:tab.id,...args},
    'grant','operation',new AbortController().signal);
  return {session,run};
}

test('a queued browser action rechecks local policy before contacting the provider',async t=>{
  const held=Promise.withResolvers();
  const {session,run}=fixture(t,'headless',()=>assert.fail('The provider must not receive a denied action'));
  const running=session.busy.run('held',()=>held.promise);
  const queued=run('browser_evaluate',{expression:'() => 1'});
  assert.equal(session.busy.queued,1);
  policy('observe_only');
  held.resolve();
  await running;
  await assert.rejects(queued,{code:'BROWSER_POLICY_DENIED'});
});

test('attached-tab close checks the document marker rather than closing by provider index',async t=>{
  let guarded=false;
  const {run}=fixture(t,'attached',(name,args)=>{
    if(name==='browser_tabs'){
      assert.equal(args.action,'list');
      return tabsResult([tab]);
    }
    assert.equal(name,'browser_evaluate');
    if(args.function.includes('window.close()')){
      guarded=true;
      assert.match(args.function,/globalThis\[k\]!=="owned-tab"/);
      return result(false);
    }
    return result(true);
  });
  await assert.rejects(run('browser_tabs',{action:'close'}),{code:'BROWSER_TAB_STALE'});
  assert.ok(guarded);
});

test('a changed tab roster cannot make a delivered creation safe to retry',async t=>{
  const {run}=fixture(t,'headless',(name,args)=>{
    assert.equal(name,'browser_tabs');
    if(args.action==='list')return tabsResult([tab]);
    assert.equal(args.action,'new');
    return {content:[{type:'text',text:'### Result\nThe response did not include a tab roster.'}]};
  });
  await assert.rejects(run('browser_tabs',{action:'new'}),{
    code:'BROWSER_TAB_RESULT_UNVERIFIED',partialResult:{disposition:{delivery:'delivered_unverified',retry:'unsafe'}},
  });
});

test('a replacement tab cannot inherit attached ownership after the first navigation',async t=>{
  const before=[tab];
  const blank=[{...tab,current:false},{index:1,current:true,title:'',url:'about:blank'}];
  const replacement=[blank[0],{...blank[1],title:'Replacement',url:'https://fixture.test/replacement'}];
  let current=before;
  const {session,run}=fixture(t,'attached',(name,args)=>{
    if(name==='browser_tabs'){
      if(args.action==='new'){
        const seed=/<title>(DeskBeacon-[a-f0-9-]+)<\/title>/.exec(args.url)?.[1];
        assert.ok(seed);
        blank[1].title=seed;
        current=blank;
      }
      return tabsResult(current);
    }
    if(args.function.includes('location.replace'))current=replacement;
    return result(args.function.includes('if(name!==')?null:true);
  });
  await assert.rejects(run('browser_tabs',{action:'new',url:'https://fixture.test/owned'}),{
    code:'BROWSER_TAB_RESULT_UNVERIFIED',partialResult:{disposition:{delivery:'delivered_unverified',retry:'unsafe'}},
  });
  assert.ok(session.tabs.every(row=>row.url!==replacement[1].url||!row.owned));
});

test('the creation seed must be present before marking an attached blank tab',async t=>{
  let current=[tab];
  const {session,run}=fixture(t,'attached',(name,args)=>{
    assert.equal(name,'browser_tabs','A replacement blank tab must not receive a document marker');
    if(args.action==='new')current=[{...tab,current:false},{index:1,current:true,title:'',url:'about:blank'}];
    return tabsResult(current);
  });
  await assert.rejects(run('browser_tabs',{action:'new',timeoutMs:500}),{code:'BROWSER_TAB_RESULT_UNVERIFIED'});
  assert.ok(session.tabs.every(row=>row.index!==1||!row.owned));
});

test('a provider cleanup failure retains uncertain delivery for an in-flight mutation',async()=>{
  const provider=new BrowserProvider({callTool:async()=>{throw Error('Provider exited');}}, {}, null);
  provider.close=async()=>{throw Error('Managed cleanup unavailable');};
  await assert.rejects(provider.call('browser_tabs',{action:'new'},new AbortController().signal,true),{
    code:'BROWSER_CLEANUP_FAILED',partialResult:{disposition:{delivery:'delivered_unverified',retry:'unsafe'}},
  });
});

test('an attached browser cannot answer a dialog on the wrong tab',async t=>{
  const {run}=fixture(t,'attached',()=>assert.fail('The provider must not receive the dialog response'));
  await assert.rejects(run('browser_dialog',{accept:true}),{code:'BROWSER_DIALOG_TARGET_UNVERIFIED'});
});

test('a pending modal that hides the page title retains its verified single-tab target',async t=>{
  let handled=false;
  const {run}=fixture(t,'headless',(name,args)=>{
    if(name==='browser_tabs'){
      const response=tabsResult([{...tab,title:''}]);
      response.content[0].text+='\n\n### Modal state\n- A confirmation is open';
      return response;
    }
    assert.equal(name,'browser_handle_dialog');
    assert.equal(args.accept,false);
    handled=true;
    return result(null);
  });
  const response=await run('browser_dialog',{accept:false});
  assert.equal(response.tabId,tab.id);
  assert.ok(handled);
});
