import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { TOOL_NAMES, toolInputSchemas } from '@deskbeacon/protocol';
import ts from 'typescript';
const parsed=ts.parseConfigFileTextToJson('wrangler.jsonc',readFileSync(new URL('../../../wrangler.jsonc',import.meta.url),'utf8'));
if(parsed.error)throw Error(ts.flattenDiagnosticMessageText(parsed.error.messageText,'\n'));
const wrangler=parsed.config;
describe('Server static contract',()=>{
 it('keeps the per-device migration and adds isolated transfer metadata storage',()=>{
  expect(wrangler.kv_namespaces).toHaveLength(1);
  expect(wrangler.kv_namespaces[0].binding).toBe('OAUTH_KV');
  expect(wrangler.durable_objects.bindings).toEqual([
   {name:'DEVICE_SESSIONS',class_name:'DeviceSession'},
   {name:'REMOTE_TRANSFERS',class_name:'RemoteTransfers'},
  ]);
  expect(wrangler.migrations).toEqual([
   {tag:'v1',new_sqlite_classes:['DeviceSession']},
   {tag:'v2',new_sqlite_classes:['RemoteTransfers']},
  ]);
  expect(wrangler.d1_databases).toBeUndefined();
  expect(wrangler.r2_buckets).toBeUndefined();
 });
 it('preserves core and Desktop operations and defines Browser operations',()=>{
  expect(TOOL_NAMES.filter(name=>!name.startsWith('browser_'))).toHaveLength(50);
  expect(TOOL_NAMES.filter(name=>name.startsWith('browser_'))).toHaveLength(13);
  expect(TOOL_NAMES).toContain('batch');
  expect(TOOL_NAMES).toContain('fs_archive');
  expect(TOOL_NAMES).toContain('fs_read_many');
  expect(TOOL_NAMES).toContain('net_probe');
  expect(TOOL_NAMES).toContain('screen_capture');
 });
 it('includes desktop launch args in the server-visible tool schema',()=>{
  // Legacy calls and the public app action both use this canonical input.
  const appSchema=toolInputSchemas.desktop_app;
  expect(appSchema.safeParse({deviceId:'test',action:'launch',app:'notepad',
    launchArgs:['example.txt'],workingDirectory:'C:\\Temp'}).success).toBe(true);
  expect(appSchema.safeParse({deviceId:'test',action:'close',app:'notepad',
    launchArgs:['example.txt']}).success).toBe(false);
 });
 it('rejects invalid exec input before dispatch',()=>{
  expect(toolInputSchemas.exec_foreground.safeParse({deviceId:'dev',description:'test',
    command:{mode:'program',program:'node',args:[]}}).success).toBe(true);
  expect(toolInputSchemas.exec_foreground.safeParse({deviceId:'dev',
    command:{mode:'shell',script:'whoami'}}).success).toBe(false);
 });
});
