import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/server';
import { remoteDownloadTarget } from '@deskbeacon/protocol';

const MiB = 1024 ** 2;
export const GiB = 1024 * MiB;
export const PUT_LIMIT = 4 * GiB;
export const MAX_OBJECT_BYTES = 5 * 1024 * GiB - 5 * GiB;
export const MAX_PART_BYTES = 5 * GiB - 5 * MiB;
export const MAX_PARTS = 10_000;
export const DEFAULT_PART_BYTES = 64 * MiB;
export const MAX_TTL = 7 * 86_400;
export const DEFAULT_TTL = 86_400;
export const DEFAULT_URL_TTL = 3_600;

const id = z.uuid();
const digest = z.string().regex(/^[0-9a-fA-F]{64}$/).toLowerCase();
const size = z.number().int().min(0).max(MAX_OBJECT_BYTES);
const idempotencyKey = z.string().trim().min(1).max(128);
const filename = z.string().trim().min(1).max(255).refine(
  value => !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(value) && !['.', '..'].includes(value) &&
    new TextEncoder().encode(value).length <= 255,
  'Use a filename of up to 255 UTF-8 bytes without path separators.',
);
const state = z.enum(['awaiting_upload', 'finalizing', 'ready', 'deleting', 'deleted']);
const complete = z.discriminatedUnion('phase', [
  z.strictObject({ transferId: id, phase: z.literal('upload') }),
  z.strictObject({
    transferId: id, phase: z.literal('download'), downloadId: id,
    result: z.enum(['succeeded', 'failed', 'cancelled']),
    receivedBytes: size.optional(), sha256: digest.optional(),
  }).superRefine((input, context) => {
    if (input.result === 'succeeded' && input.receivedBytes === undefined) {
      context.addIssue({ code: 'custom', path: ['receivedBytes'], message: 'Required for succeeded.' });
    }
  }),
]);

export const remoteActions = {
  create: {
    summary: 'Reserve quota and obtain single PUT or a multipart plan.',
    schema: z.strictObject({
      filename,
      description: z.string().trim().min(1).max(120),
      sizeBytes: size,
      contentType: z.string().trim().min(1).max(128).regex(/^[\x20-\x7E]+$/).default('application/octet-stream'),
      sha256: digest.optional(),
      uploadMode: z.enum(['auto', 'put', 'multipart']).default('auto'),
      retention: z.enum(['after_download', 'retain']).default('after_download'),
      ttlSeconds: z.number().int().min(1).max(MAX_TTL).default(DEFAULT_TTL),
      idempotencyKey: idempotencyKey.optional(),
    }),
    example: { filename: 'example.zip', description: 'Transfer example data', sizeBytes: 50 },
  },
  upload_urls: {
    summary: 'Renew a PUT URL or obtain up to 32 signed part URLs.',
    schema: z.strictObject({
      transferId: id,
      partNumbers: z.array(z.number().int().min(1).max(MAX_PARTS)).min(1).max(32)
        .refine(parts => new Set(parts).size === parts.length, 'Part numbers must be unique.').optional(),
    }),
    example: { transferId: '00000000-0000-4000-8000-000000000001', partNumbers: [1, 2] },
  },
  complete: {
    summary: 'Verify an upload with R2 or record a receiver’s explicit outcome.',
    schema: complete,
    example: { transferId: '00000000-0000-4000-8000-000000000001', phase: 'upload' },
  },
  download: {
    summary: 'Start a device background download (mode=device) or issue a GET URL (mode=url).',
    schema: z.union([
      z.strictObject({
        transferId: id, mode: z.literal('url').default('url'),
        downloadId: id.optional(), idempotencyKey: idempotencyKey.optional(),
      }).refine(value => !(value.downloadId && value.idempotencyKey), 'Choose downloadId or idempotencyKey.'),
      remoteDownloadTarget.extend({ transferId: id, mode: z.literal('device'), idempotencyKey: idempotencyKey.optional() }),
    ]),
    example: { transferId: '00000000-0000-4000-8000-000000000001', mode: 'url' },
  },
  status: {
    summary: 'Read this grant’s transfer metadata. Pass downloadId for live device progress, speed and ETA.',
    schema: z.strictObject({ transferId: id, downloadId: id.optional() }),
    example: { transferId: '00000000-0000-4000-8000-000000000001' },
  },
  cancel: {
    summary: 'Stop a device background download without deleting the R2 object.',
    schema: z.strictObject({ transferId: id, downloadId: id }),
    example: { transferId: '00000000-0000-4000-8000-000000000001', downloadId: '00000000-0000-4000-8000-000000000002' },
  },
  list: {
    summary: 'List this grant’s transfers with filters and a stable cursor.',
    schema: z.strictObject({
      filename: z.string().trim().min(1).max(255).optional(), status: state.optional(),
      createdAfter: z.iso.datetime({ offset: true }).optional(), createdBefore: z.iso.datetime({ offset: true }).optional(),
      includeDeleted: z.boolean().default(false),
      cursor: z.string().regex(/^\d{13}:\w{8}-\w{4}-\w{4}-\w{4}-\w{12}$/).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    example: { limit: 20 },
  },
  delete: {
    summary: 'Cancel when requested and delete an R2 object. Device files are independent.',
    schema: z.strictObject({ transferId: id, force: z.boolean().default(false) }),
    example: { transferId: '00000000-0000-4000-8000-000000000001' },
  },
} as const;

export type RemoteAction = keyof typeof remoteActions;
export type RemoteInput<A extends RemoteAction> = z.infer<(typeof remoteActions)[A]['schema']>;
export type RemoteRequest = { [A in RemoteAction]: { action: A; args: RemoteInput<A> } }[RemoteAction];
export const REMOTE_DESCRIPTION = 'Exchange temporary files through a private object store.';
const envelope = z.strictObject({ action: z.string().min(1).max(32), args: z.record(z.string(), z.unknown()).default({}) });

export function parseRemoteRequest(input: unknown): RemoteRequest | undefined {
  const parsed = envelope.safeParse(input);
  if (!parsed.success || !Object.hasOwn(remoteActions, parsed.data.action)) return undefined;
  const action = parsed.data.action as RemoteAction;
  const args = remoteActions[action].schema.safeParse(parsed.data.args);
  return args.success ? { action, args: args.data } as RemoteRequest : undefined;
}

export function remoteTool(): Tool {
  return {
    name: 'remote_transfer',
    description: REMOTE_DESCRIPTION,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: { action: { type: 'string', enum: Object.keys(remoteActions) }, args: { type: 'object' } },
    },
  };
}

export function remoteHelp(action?: string): Record<string, unknown> | undefined {
  if (action === undefined) return {
    actions: Object.entries(remoteActions).map(([action, definition]) => ({ action, summary: definition.summary })),
  };
  if (!Object.hasOwn(remoteActions, action)) return undefined;
  const { example, schema, summary } = remoteActions[action as RemoteAction];
  return {
    action, description: summary, argsSchema: z.toJSONSchema(schema, { io: 'input' }),
    example: { action, args: example }, authorization: 'deskbeacon:agent',
    availability: 'Requires a configured private R2 bucket.',
    result: 'Bytes travel directly to or from R2. Device downloads return an ID immediately, verify the file, and report completion automatically. URL downloads require explicit completion.',
    recovery: 'Check status. Reuse the idempotency key to retry device admission, or renew a URL for an existing URL session.',
  };
}
