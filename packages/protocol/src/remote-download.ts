import { z } from 'zod';

export const REMOTE_DOWNLOAD_CAPABILITY = 'remote-download-v1';
const id = z.uuid();
const grantId = z.string().min(1).max(128);
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const remoteDownloadTarget = z.strictObject({
  deviceId: grantId,
  targetPath: z.string().min(1).max(4096).refine(path => !/[\x00-\x1f]/.test(path)),
  overwrite: z.boolean().default(false),
});

export const remoteDownloadJob = remoteDownloadTarget.extend({
  downloadId: id, transferId: id, grantId,
  sizeBytes: bytes, expectedSha256: sha256.optional(),
  etag: z.string().regex(/^"[\x21\x23-\x7e]{1,256}"$/),
  expiresAt: z.number().int().positive(),
});
export const remoteDownloadProgress = z.strictObject({
  downloadId: id,
  status: z.enum(['queued', 'downloading', 'verifying', 'committing', 'waiting', 'completed', 'failed', 'cancelled']),
  receivedBytes: bytes,
  totalBytes: bytes,
  bytesPerSecond: z.number().nonnegative().nullable(),
  etaSeconds: z.number().nonnegative().nullable(),
  sampledAt: z.number().int().positive(),
  errorCode: z.string().regex(/^[A-Z_]{1,64}$/).optional(),
  sha256: sha256.optional(),
});
export const remoteDownloadCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), job: remoteDownloadJob }),
  z.strictObject({ action: z.enum(['status', 'cancel']), downloadId: id, grantId }),
]);
export const remoteDownloadLease = z.strictObject({
  url: z.url({ protocol: /^https$/, hostname: /^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/ }),
  expiresAt: z.number().int().positive(),
}).refine(lease => {
  const url = new URL(lease.url);
  return !url.username && !url.password && !url.port && !url.hash;
});
export const remoteDownloadError = z.string().regex(/^[A-Z_]{1,64}$/);

export type RemoteDownloadJob = z.infer<typeof remoteDownloadJob>;
export type RemoteDownloadProgress = z.infer<typeof remoteDownloadProgress>;
export type RemoteDownloadCommand = z.infer<typeof remoteDownloadCommand>;
export type RemoteDownloadLease = z.infer<typeof remoteDownloadLease>;
