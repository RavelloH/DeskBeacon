import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { TOOL_NAMES, toolInputSchemas, type ToolName } from '@deskbeacon/protocol';
import { makeMcpServer } from '../src/api.js';
import type { Env } from '../src/env.js';
import { domains, type Action } from '../src/mcp-actions.js';
import { getMcpHelp, listMcpTools, resolveMcpCall } from '../src/mcp-registry.js';

const deviceId = 'device-id';
const legacyDesktop = { deviceId, action: 'check', refId: '@sExample:e1' };
const newDesktop = { deviceId, action: 'control', args: { action: 'check', refId: '@sExample:e1' } };
const batch = (tool: string, action: string, args: Record<string, unknown>) => ({
  deviceId, action: 'run', args: { description: 'Example', stages: [{ calls: [{ id: 'task', tool, action, args }] }] },
});

describe('MCP action registry', () => {
  it('covers every operation and preserves legacy canonical parameters for each example', () => {
    const covered = new Set<string>();
    for (const [tool, domain] of Object.entries(domains)) {
      for (const [action, definition] of Object.entries<Action>(domain.actions)) {
        const input = {
          ...(definition.operation !== 'device_list' && { deviceId }),
          action,
          args: definition.example,
        };
        const resolved = resolveMcpCall(tool, input);
        expect(resolved, tool + '.' + action).toMatchObject({ operation: definition.operation });
        expect(getMcpHelp({ tool, action })).toMatchObject({ example: input });
        if (definition.operation === 'batch') {
          covered.add('batch');
          continue;
        }
        const legacy = {
          ...definition.example,
          ...(definition.operation !== 'device_list' && { deviceId }),
          ...(definition.fixedAction && { action: definition.fixedAction }),
        };
        expect(resolved).toEqual({
          operation: definition.operation,
          input: toolInputSchemas[definition.operation].parse(legacy),
        });
        covered.add(definition.operation);
      }
    }
    expect([...covered].sort()).toEqual([...TOOL_NAMES].sort());
  });

  it('lists only domains, with conservative mixed-operation annotations', () => {
    const tools = listMcpTools();
    const names = tools.map(tool => tool.name);
    expect(names).toEqual(['help', ...Object.keys(domains)]);
    expect(new Set(names).size).toBe(names.length);
    expect(tools.find(tool => tool.name === 'fs')?.annotations?.readOnlyHint).toBe(true);
    for (const name of ['fs_mutate', 'desktop_control', 'task', 'transfer', 'http', 'batch', 'network','browser']) {
      expect(tools.find(tool => tool.name === name)?.annotations?.readOnlyHint).toBe(false);
    }
    expect(tools.find(tool => tool.name === 'desktop')?.inputSchema.properties?.action).toMatchObject({
      enum: expect.arrayContaining(['wait', 'screenshot', 'session_list', 'session_info']),
    });
  });

  it('does not accept provider commands, local paths or a remote-supplied attach token',()=>{
    expect(resolveMcpCall('browser_run_code_unsafe',{deviceId})).toMatchObject({code:'UNKNOWN_TOOL'});
    expect(resolveMcpCall('browser',{deviceId,action:'attach',args:{token:'synthetic'}})).toMatchObject({code:'INVALID_INPUT'});
    expect(resolveMcpCall('browser',{deviceId,action:'navigate',args:{
      action:'goto',sessionId:'session',tabId:'tab',url:'file:///local.txt',
    }})).toMatchObject({code:'INVALID_INPUT'});
    expect(resolveMcpCall('batch',batch('browser','status',{}))).toMatchObject({code:'INVALID_INPUT'});
    expect(getMcpHelp({tool:'browser',action:'attach'})).toMatchObject({argsSchema:{
      properties:{profileDirectory:expect.any(Object)},additionalProperties:false,
    }});
  });

  it('offers three help levels and presents canonical constraints without envelope fields in args', () => {
    expect(getMcpHelp({})).toMatchObject({ schemaVersion: '2', toolCatalogVersion: '2', tools: expect.any(Array) });
    expect(getMcpHelp({ tool: 'fs' }).actions).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'read' })]));
    const page = getMcpHelp({ tool: 'fs', action: 'archive_list' });
    expect(page).toMatchObject({
      authorization: 'deskbeacon:agent', effect: 'observe', deviceIdRequired: true,
      argsSchema: {
        required: ['archivePath'],
        properties: { limit: { default: 200, maximum: 2000 } },
        additionalProperties: false,
      },
    });
    expect(JSON.stringify(page.argsSchema)).not.toContain('deviceId');
    expect(JSON.stringify(page.argsSchema)).not.toContain('"action"');
    expect(getMcpHelp({ tool: 'fs_read' })).toMatchObject({ code: 'UNKNOWN_TOOL' });
    expect(getMcpHelp({ tool: 'remote_transfer' })).toMatchObject({ code: 'REMOTE_TRANSFER_NOT_CONFIGURED' });
    expect(getMcpHelp({ tool: 'remote_transfer', action: 'create' }, true)).toMatchObject({
      authorization: 'deskbeacon:agent', argsSchema: { required: expect.arrayContaining(['filename','sizeBytes']) },
    });
    expect(getMcpHelp({ action: 'read' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(getMcpHelp({ tool: 'fs', action: 'archive_extract' })).toMatchObject({ code: 'UNKNOWN_ACTION' });
    expect(getMcpHelp({ tool: 'desktop', action: 'wait', extra: true })).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('keeps same-name payloads deterministic and fails closed on ambiguous arguments', () => {
    expect(resolveMcpCall('desktop_control', legacyDesktop)).toEqual({
      operation: 'desktop_control', input: legacyDesktop,
    });
    expect(resolveMcpCall('desktop_control', newDesktop)).toMatchObject({
      operation: 'desktop_control', input: legacyDesktop,
    });
    for (const input of [
      { ...newDesktop, refId: '@sOther:e2' },
      { ...legacyDesktop, args: {} },
      { ...newDesktop, args: { ...newDesktop.args, deviceId: 'other' } },
      { deviceId, action: 'control', refId: '@sOther:e2' },
    ]) {
      expect(resolveMcpCall('desktop_control', input)).toMatchObject({ isError: true });
    }
    expect(resolveMcpCall('fs', { action: 'read', args: { path: '.' } })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(resolveMcpCall('device', { deviceId, action: 'list' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(resolveMcpCall('fs', { deviceId, action: 'archive_list', args: { action: 'extract', archivePath: 'a.zip' } }))
      .toMatchObject({ code: 'INVALID_INPUT' });
    expect(resolveMcpCall('fs', { deviceId, action: 'constructor' })).toMatchObject({ code: 'UNKNOWN_ACTION' });
  });

  it('enforces the current whitelist, nested schemas and same-device limit for V2 batches', () => {
    expect(resolveMcpCall('batch', batch('fs', 'read', { path: 'a' }))).toMatchObject({
      operation: 'batch', input: { deviceId, stages: [{ calls: [{ tool: 'fs_read', input: { path: 'a' } }] }] },
    });
    for (const [tool, action, args] of [
      ['desktop', 'status', {}],
      ['remote_transfer', 'create', {}],
      ['device', 'list', {}],
      ['batch', 'run', {}],
      ['fs', 'read', { path: 'a', deviceId: 'other' }],
      ['fs', 'read', { path: 'a', unrecognized: true }],
    ] as const) {
      expect(resolveMcpCall('batch', batch(tool, action, args))).toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(resolveMcpCall('batch', { ...batch('fs', 'read', { path: 'a' }), stages: [] })).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

function fixture(lookupOAuthGrant?:()=>Promise<string|undefined>) {
  const dispatch = vi.fn(async (_url: string, options: RequestInit) => {
    const sent = JSON.parse(String(options.body)) as { name: ToolName; input: unknown; grantId: string };
    const { name, input, grantId } = sent;
    const data = name === 'screen_capture' ? { base64: 'AA==', mimeType: 'image/png', width: 1 } : { name, input, grantId };
    return Response.json({ status: 'completed', data });
  });
  const env = {
    DEVICE_SESSIONS: { idFromName: (id: string) => id, get: () => ({ fetch: dispatch }) },
  } as unknown as Env;
  const handler = createMcpHandler(() =>
    makeMcpServer(env, 'authorized-grant',undefined,undefined,undefined,lookupOAuthGrant), { legacy: 'stateless' });
  let id = 0;
  const request = async (method: string, params: Record<string, unknown> = {}, modern = false) => {
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    };
    if (modern) {
      headers['MCP-Protocol-Version'] = '2026-07-28';
      headers['Mcp-Method'] = method;
      if (method === 'tools/call') headers['Mcp-Name'] = String(params.name);
      params = {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
          [CLIENT_INFO_META_KEY]: { name: 'modern-test', version: '1' },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      };
    }
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }));
    expect(response.status).toBe(200);
    const raw = await response.text();
    const sse = raw.split('\n').find(line => line.startsWith('data: '));
    return JSON.parse(sse ? sse.slice(6) : raw).result;
  };
  const call = (name: string, args: Record<string, unknown>) => request('tools/call', { name, arguments: args });
  return { request, call, dispatch };
}

describe('MCP HTTP protocol dispatch', () => {
  it('links Desktop dispatch to the management grant without changing the runtime grant', async () => {
    const lookup=vi.fn<()=>Promise<string|undefined>>().mockResolvedValueOnce('provider-grant').mockResolvedValueOnce(undefined);
    const {call,dispatch}=fixture(lookup);
    await call('fs_read',{deviceId,path:'a'});
    expect(lookup).not.toHaveBeenCalled();
    await call('desktop',{deviceId,action:'status',args:{}});
    expect(JSON.parse(String(dispatch.mock.calls[1]?.[1].body))).toMatchObject({
      name:'desktop_status',grantId:'authorized-grant',oauthGrantId:'provider-grant',
    });
    const denied=await call('desktop_status',{deviceId});
    expect(denied.structuredContent.code).toBe('FORBIDDEN');
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('refreshes the visible list while old names remain directly callable', async () => {
    const { request, call, dispatch } = fixture();
    await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    const catalog = await request('tools/list');
    expect(catalog).toEqual(await request('tools/list'));
    expect(catalog.nextCursor).toBeUndefined();
    expect((await request('tools/list', { cursor: 'unsupported' })).tools).toEqual([]);
    const hidden = await call('fs_read', { deviceId, path: 'a', maxBytes: 1000 });
    const visible = await call('fs', { deviceId, action: 'read', args: { path: 'a', maxBytes: 1000 } });
    expect(visible).toEqual(hidden);
    expect(visible.structuredContent.data).toMatchObject({ name: 'fs_read', grantId: 'authorized-grant' });
    await call('fs', { deviceId, action: 'read', args: { path: 'a', deviceId: 'other' } });
    await call('help', { tool: 'fs', action: 'read' });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('preserves a single image result for the public and hidden capture names', async () => {
    const { call } = fixture();
    const legacy = await call('screen_capture', { deviceId });
    expect(await call('desktop', { deviceId, action: 'screenshot' })).toEqual(legacy);
    expect(legacy.content).toEqual([
      { type: 'image', data: 'AA==', mimeType: 'image/png' }, { type: 'text', text: expect.any(String) },
    ]);
    expect(legacy.structuredContent.data).toEqual({ mimeType: 'image/png', width: 1 });
  });

  it('serves both public tools and hidden aliases to a modern stateless client', async () => {
    const { request, dispatch } = fixture();
    const list = await request('tools/list', {}, true);
    expect(list.tools.map((tool: { name: string }) => tool.name)).toEqual(listMcpTools().map(tool => tool.name));
    const legacy = await request('tools/call', { name: 'device_info', arguments: { deviceId } }, true);
    const current = await request('tools/call', { name: 'device', arguments: { action: 'info', deviceId } }, true);
    expect(current).toEqual(legacy);
    expect(current.structuredContent.data.name).toBe('device_info');
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});
