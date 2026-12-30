export interface Env {
  OAUTH_KV: KVNamespace;
  DEVICE_SESSIONS: DurableObjectNamespace;
  ASSETS: {fetch(request:Request):Promise<Response>};
  SECURITY_RATE_LIMIT: {limit(input:{key:string}):Promise<{success:boolean}>};
  REMOTE_TRANSFERS?: DurableObjectNamespace;
  R2_REMOTE_ACCOUNT_ID?: string;
  R2_REMOTE_BUCKET?: string;
  R2_REMOTE_ACCESS_KEY_ID?: string;
  R2_REMOTE_SECRET_ACCESS_KEY?: string;
  R2_REMOTE_LINK_TTL?: string;

  MCP_BASE_URL?: string;
  MCP_AUTH_SECRET: string;
}

export type GrantProps =
  | { kind: 'agent'; ownerId: string; grantId: string; actorName?: string }
  | { kind: 'device'; ownerId: string; deviceId: string; deviceName?: string };

export interface DeviceRecord {
  deviceId: string;
  label: string;
  lastSeenAt: string | null;
  state: 'online' | 'offline' | 'unknown';
  protocolVersion?: number;
  platform?: string;
  clientVersion?: string;
}

export function deviceStub(env: Env, deviceId: string): DurableObjectStub {
  return env.DEVICE_SESSIONS.get(env.DEVICE_SESSIONS.idFromName(deviceId));
}
