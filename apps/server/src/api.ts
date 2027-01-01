import { createMcpHandler, Server, type CallToolResult, type ContentBlock } from "@modelcontextprotocol/server";
import { toolInputSchemas, LIMITS, type ToolName } from "@deskbeacon/protocol";
import type { Env, GrantProps, DeviceRecord } from "./env.js";
import { executeToolBatch } from '@deskbeacon/protocol';
import type { BatchInput } from "@deskbeacon/protocol";
import { resolveActorName } from "./oauth-actor.js";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import {listOwnerGrants,activeDeviceClientIds} from "./device-authorizations.js";
import { getMcpHelp, listMcpTools, resolveMcpCall } from "./mcp-registry.js";
import { parseRemoteRequest } from "./remote-transfer-contract.js";
import { r2Settings } from "./remote-transfer-r2.js";

type ApiCtx = ExecutionContext & { props?: GrantProps; auth?: { scope?: string[]; clientId?: string; token?: string } };
const scopeAgent = "deskbeacon:agent", scopeDevice = "deskbeacon:device";

async function registry(env: Env, oauth: Pick<OAuthHelpers,"listUserGrants">): Promise<DeviceRecord[]> {
  const authorized=activeDeviceClientIds(await listOwnerGrants(oauth));
  if(!authorized.size)return [];
  const devices: DeviceRecord[] = [];
  let cursor: string | undefined;
  do {
    const keys = await env.OAUTH_KV.list({ prefix: "device:", limit: 250, ...(cursor ? { cursor } : {}) });
    for (const key of keys.keys) {
      if(!authorized.has(key.name.slice("device:".length)))continue;
      const record = await env.OAUTH_KV.get(key.name, "json") as DeviceRecord | null;
      if (record && record.deviceId && authorized.has(record.deviceId)) devices.push(record);
    }
    cursor = keys.list_complete ? undefined : keys.cursor;
  } while (cursor && devices.length < 2000);
  return devices;
}

function secureError(code: string, message: string, operationId?: string): Record<string, unknown> {
  return { isError: true, code, message, ...(operationId ? { operationId } : {}) };
}

export async function dispatchTool(env: Env, name: ToolName, input: unknown, grantId: string, actorName?: string, oauth?: Pick<OAuthHelpers,"listUserGrants">, oauthGrantId?:string): Promise<Record<string,unknown>> {
  const schema = toolInputSchemas[name];
  const validated = schema.safeParse(input);
  if (!validated.success) return secureError("INVALID_INPUT", validated.error.message.slice(0, 1500));
  const data = validated.data as Record<string, unknown>;
  if (name === "batch") {
    const batch = data as unknown as BatchInput;
    // History is stored by the DO, not on the device. Rare history-containing
    // batches retain the server orchestrator; commands still use the device pool.
    if(batch.stages.some(s=>s.calls.some(c=>c.tool==='operation_get'||c.tool==='operation_output')) ||
       new TextEncoder().encode(JSON.stringify(batch)).byteLength>LIMITS.controlFrameBytes-16_384) {
      if (batch.version === 2) return secureError('INVALID_INPUT', 'Batch V2 must fit one device request.');
      return executeToolBatch(batch,(tool,subInput)=>dispatchTool(env,tool,subInput,grantId,actorName,oauth));
    }
  }
  if (name === "device_list") {
    if(!oauth)return secureError("OAUTH_UNAVAILABLE","Cannot verify device grants");
    const records = await registry(env,oauth);
    // Check live DO WebSocket state only on Agent demand, never by polling.
    // Limit concurrent DO calls to keep list operations bounded.
    const updated: DeviceRecord[] = [];
    for (let offset = 0; offset < records.length; offset += 8) {
      const batch = records.slice(offset, offset + 8);
      updated.push(...await Promise.all(batch.map(async record => {
        try {
          const stub = env.DEVICE_SESSIONS.get(env.DEVICE_SESSIONS.idFromName(record.deviceId));
          const response = await stub.fetch("https://device.internal/status");
          if (!response.ok) return { ...record, state: "unknown" as const };
          const state = await response.json() as { online?: boolean };
          return { ...record, state: state.online ? "online" as const : "offline" as const };
        } catch {
          return { ...record, state: "unknown" as const };
        }
      })));
    }
    return { devices: updated, onlineStatus: "checked on request", offlineHint: "Offline only means no active device WebSocket. Start deskbeacon or deskbeacon service start on that computer; if unreachable, check power and network." };
  }
  const deviceId = data.deviceId as string;
  const stub = env.DEVICE_SESSIONS.get(env.DEVICE_SESSIONS.idFromName(deviceId));
  const result = await stub.fetch("https://device.internal/rpc", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, input: data, grantId, oauthGrantId, actorName, operationId: crypto.randomUUID() }),
  });
  const body = await result.json() as Record<string, unknown>;
  if (name==='batch' && body.status==='completed' && body.data &&
      typeof body.data==='object' && 'stages' in body.data)
    return { ...(body.data as Record<string, unknown>), operationId: body.operationId };
  if (body.isError === true && body.code === "DEVICE_OFFLINE") {
    return { ...body, nextStep: "The target device has no active WebSocket. On that computer, launch deskbeacon (foreground) or deskbeacon service start (background). Confirm network and power; then retry device_list before retrying the operation." };
  }
  return body;
}

function mcpResult(result: Record<string, unknown>, operation?: ToolName): CallToolResult {
  const isError = result.isError === true;
  const content: ContentBlock[] = [];
  let structuredContent = result;
  const data = result.data;
  if (!isError && (operation === 'screen_capture'||operation==='browser_screenshot') && data && typeof data === 'object' && 'base64' in data) {
    const { base64, mimeType, ...metadata } = data as { base64: string; mimeType: string };
    content.push({ type: 'image', data: base64, mimeType });
    content.push({ type: 'text', text: JSON.stringify({ mimeType, ...metadata }) });
    structuredContent = { ...result, data: { mimeType, ...metadata } };
  } else {
    content.push({ type: 'text', text: JSON.stringify(result) });
  }
  return { content, structuredContent, isError } as CallToolResult;
}

const visibleTools = listMcpTools();
const toolsWithRemote = listMcpTools(true);

export function makeMcpServer(env: Env, grantId: string, actorName?: string, oauth?: Pick<OAuthHelpers,"listUserGrants">, ownerId?: string,
  lookupOAuthGrant?:()=>Promise<string|undefined>): Server {
  // The SDK's public protocol handlers let aliases share tools/call without publishing a second catalog.
  const server = new Server({ name: 'deskbeacon', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transfers = ownerId && env.REMOTE_TRANSFERS && r2Settings(env) ? env.REMOTE_TRANSFERS : undefined;
  server.setRequestHandler('tools/list', request => {
    if (request.params?.cursor !== undefined) return { tools: [] };
    return { tools: transfers ? toolsWithRemote : visibleTools };
  });
  server.setRequestHandler('tools/call', async ({ params }) => {
    const input = params.arguments ?? {};
    if (params.name === 'help') return mcpResult(getMcpHelp(input, Boolean(transfers)));
    if (params.name === 'remote_transfer') {
      if (!ownerId || !transfers) return mcpResult(secureError('REMOTE_TRANSFER_NOT_CONFIGURED', 'Remote transfer storage is not configured.'));
      const call = parseRemoteRequest(input);
      if (!call) return mcpResult(secureError('INVALID_INPUT', 'Invalid arguments. Call help for remote_transfer and the action.'));
      const deviceDownload = call.action === 'download' && call.args.mode === 'device';
      const oauthGrantId = deviceDownload && lookupOAuthGrant ? await lookupOAuthGrant() : undefined;
      if (deviceDownload && (!oauthGrantId || !oauth)) return mcpResult(secureError('FORBIDDEN', 'Agent grant is no longer available.'));
      if (call.action === 'download' && call.args.mode === 'device' && oauth &&
          !activeDeviceClientIds(await listOwnerGrants(oauth)).has(call.args.deviceId))
        return mcpResult(secureError('FORBIDDEN', 'Device is not authorized.'));
      const stub = transfers.get(transfers.idFromName(ownerId));
      try {
        const response = await stub.fetch('https://transfer.internal/rpc', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant: grantId, ownerId, oauthGrantId, call }),
        });
        return mcpResult(await response.json() as Record<string, unknown>);
      } catch {
        return mcpResult(secureError('REMOTE_TRANSFER_UNAVAILABLE', 'Check transfer status before retrying.'));
      }
    }
    const call = resolveMcpCall(params.name, input);
    if ('isError' in call) return mcpResult(call);
    const revocable=call.operation.startsWith('browser_')||call.operation.startsWith('desktop_')||call.operation==='screen_capture'||
      (call.operation==='batch' && (call.input as {version?: number}).version === 2);
    const oauthGrantId=revocable&&lookupOAuthGrant?await lookupOAuthGrant():undefined;
    if(revocable&&lookupOAuthGrant&&!oauthGrantId)return mcpResult(secureError('FORBIDDEN','Agent grant is no longer available'));
    const result = await dispatchTool(env, call.operation, call.input, grantId, actorName, oauth, oauthGrantId);
    return mcpResult(result, call.operation);
  });
  return server;
}

export async function handleApiRequest(request: Request, env: Env, ctx: ApiCtx, oauth: Pick<OAuthHelpers, "lookupClient"|"listUserGrants"|"unwrapToken">): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const props = ctx.props;
  const scopes = ctx.auth?.scope ?? [];
  if (pathname === "/mcp") {
    if (props?.kind !== "agent" || !scopes.includes(scopeAgent)) return Response.json({ error: "FORBIDDEN" }, { status: 403 });
    const grantId = props.grantId;
    const actorName = await resolveActorName(oauth, props.actorName, ctx.auth?.clientId);
    const lookupOAuthGrant=async()=>{
      // The OAuth provider's management ID is different from the existing
      // DeskBeacon grant ID in token props. Both are authenticated.
      const token=ctx.auth?.token;
      if(!token)return undefined;
      const summary=await oauth.unwrapToken<GrantProps>(token);
      const grant=summary?.grant.props;
      return grant?.kind==='agent'&&grant.grantId===grantId?summary?.grantId:undefined;
    };
    const handler = createMcpHandler(() => makeMcpServer(env, grantId, actorName, oauth, props.ownerId,lookupOAuthGrant), { legacy: "stateless" });
    return handler.fetch(request);
  }
  if (pathname === "/device/connect") {
    if (props?.kind !== "device" || !scopes.includes(scopeDevice)) return Response.json({ error: "FORBIDDEN" }, { status: 403 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "WebSocket required" }, { status: 426 });
    // KV is the source of truth for the user-defined device label.
    // OAuth grant metadata is only a fallback for devices paired before this registry existed.
    const key = "device:" + props.deviceId;
    const existing = await env.OAUTH_KV.get(key, "json") as DeviceRecord | null;
    const record: DeviceRecord = {
      ...existing,
      deviceId: props.deviceId,
      label: existing?.label || props.deviceName || (await oauth.lookupClient(props.deviceId))?.clientName || "DeskBeacon device",
      lastSeenAt: new Date().toISOString(),
      state: "unknown",
    };
    await env.OAUTH_KV.put(key, JSON.stringify(record));
    const stub = env.DEVICE_SESSIONS.get(env.DEVICE_SESSIONS.idFromName(props.deviceId));
    return stub.fetch(new Request("https://device.internal/connect", { headers: { upgrade: "websocket", "x-device-id": props.deviceId, "x-owner-id": props.ownerId } }));
  }
  if (pathname === "/device/info") {
    if (props?.kind !== "device" || !scopes.includes(scopeDevice)) return Response.json({ error: "FORBIDDEN" }, { status: 403 });
    const record = await env.OAUTH_KV.get("device:" + props.deviceId, "json") as DeviceRecord | null;
    return Response.json({ deviceId: props.deviceId, protocolVersion: 1, label: record?.label ?? props.deviceName ?? (await oauth.lookupClient(props.deviceId))?.clientName ?? "DeskBeacon device" });
  }
  return new Response("Not found", { status: 404 });
}
