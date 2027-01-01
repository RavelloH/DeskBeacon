import type { RemoteInput } from './remote-transfer-contract.js';
import { DEFAULT_PART_BYTES, MAX_PARTS, MAX_PART_BYTES } from './remote-transfer-contract.js';
import type { R2Part } from './remote-transfer-r2.js';
import type { RemoteDownloadProgress } from '@deskbeacon/protocol';

const minute = 60_000;
export const RETRY_MS = 10_000;
export const LATE_WRITE_MS = 5 * minute;
export const TOMBSTONE_MS = 86_400_000;
export const MAX_DOWNLOADS = 64;
export type DownloadState = 'issued' | 'completed' | 'failed' | 'cancelled' | 'expired';

export interface Download {
  id: string;
  idempotency?: string;
  status: DownloadState;
  createdAt: number;
  expiresAt: number;
  receivedBytes?: number;
  sha256?: string;
  device?: { id: string; fingerprint: string; oauthGrantId?: string };
  terminal?: RemoteDownloadProgress;
}

export interface Transfer {
  id: string;
  key: string;
  grant: string;
  idempotency?: string;
  requestHash: string;
  filename: string;
  description: string;
  contentType: string;
  expectedBytes: number;
  expectedSha256?: string;
  status: 'awaiting_upload' | 'finalizing' | 'ready' | 'deleting' | 'deleted';
  uploadMode: 'put' | 'multipart';
  retention: RemoteInput<'create'>['retention'];
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
  nextAt: number;
  partSize?: number;
  totalParts?: number;
  uploadId?: string;
  actualBytes?: number;
  etag?: string;
  lastPutExpiresAt?: number;
  cleanupAt?: number;
  failure?: string;
  downloads: Download[];
  signed: number;
}

export function partPlan(size: number) {
  const partSize = Math.max(DEFAULT_PART_BYTES, Math.ceil(size / MAX_PARTS));
  if (partSize > MAX_PART_BYTES || size === 0) return undefined;
  return { partSize, totalParts: Math.ceil(size / partSize) };
}

export function partRange(transfer: Transfer, number: number) {
  if (!transfer.partSize || !transfer.totalParts || number < 1 || number > transfer.totalParts) return undefined;
  const offsetBytes = (number - 1) * transfer.partSize;
  return { partNumber: number, offsetBytes, lengthBytes: Math.min(transfer.partSize, transfer.expectedBytes - offsetBytes) };
}

export function validatedParts(transfer: Transfer, parts: R2Part[]) {
  if (parts.length !== transfer.totalParts) return undefined;
  const sorted = [...parts].sort((a, b) => a.number - b.number);
  return sorted.every((part, index) => part.number === index + 1 &&
    partRange(transfer, part.number)?.lengthBytes === part.size) ? sorted : undefined;
}

export function expireDownloads(transfer: Transfer, now: number) {
  for (const download of transfer.downloads) {
    if (download.status === 'issued' && download.expiresAt <= now) download.status = 'expired';
  }
}

export function nextTransferWork(transfer: Transfer) {
  return Math.min(transfer.expiresAt, ...transfer.downloads.filter(download => download.status === 'issued').map(download => download.expiresAt));
}

const timestamp = (ms: number) => new Date(ms).toISOString();

export function publicTransfer(record: Transfer) {
  return {
    transferId: record.id,
    filename: record.filename,
    description: record.description,
    expectedBytes: record.expectedBytes,
    actualBytes: record.actualBytes,
    expectedSha256: record.expectedSha256,
    contentType: record.contentType,
    uploadMode: record.uploadMode,
    retention: record.retention,
    status: record.status,
    createdAt: timestamp(record.createdAt),
    updatedAt: timestamp(record.updatedAt),
    expiresAt: timestamp(record.expiresAt),
    ...(record.failure && { errorCode: record.failure }),
    ...(record.totalParts !== undefined && {
      partSize: record.partSize, totalParts: record.totalParts, recommendedConcurrency: 8,
    }),
    ...(record.etag && { etag: record.etag }),
    ...(record.actualBytes !== undefined && { uploadVerification: {
      size: 'r2-head', sha256: record.expectedSha256 ? 'declared' : 'unknown',
    } }),
  };
}

export function publicDownload(download: Download) {
  return {
    downloadId: download.id,
    status: download.status,
    createdAt: timestamp(download.createdAt),
    expiresAt: timestamp(download.expiresAt),
    receivedBytes: download.receivedBytes,
    ...(download.device ? {
      mode: 'device', deviceId: download.device.id, verifiedSha256: download.sha256,
      verification: 'device', progressSource: download.terminal ? 'device' : 'unavailable',
      ...(download.terminal && { progress: download.terminal }),
    } : { reportedSha256: download.sha256, verification: 'report-only', progressSource: 'external-report' }),
  };
}
