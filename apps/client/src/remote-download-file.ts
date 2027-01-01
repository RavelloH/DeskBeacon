import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath, statfs, open, mkdtemp, link, rename, unlink, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { networkFetch } from './outbound-network.js';
import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { RemoteDownloadJob, RemoteDownloadLease } from '@deskbeacon/protocol';

export class DownloadError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}

export function localTarget(path: string) {
  if (!isAbsolute(path) || path.endsWith(sep) || path.split(/[\\/]/).some(part => part === '..' || part === '.'))
    throw new DownloadError('DOWNLOAD_PATH_INVALID');
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(path)) throw new DownloadError('DOWNLOAD_PATH_INVALID');
    for (const part of path.slice(3).split(/[\\/]/)) {
      if (!part || /[:<>|?*"]|[ .]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))
        throw new DownloadError('DOWNLOAD_PATH_INVALID');
    }
  }
  const output = resolve(path);
  if (output === parse(output).root) throw new DownloadError('DOWNLOAD_PATH_INVALID');
  return output;
}

type Info = NonNullable<Awaited<ReturnType<typeof fileInfo>>>;
type FileDestination = Pick<RemoteDownloadJob, 'targetPath' | 'overwrite' | 'sizeBytes'>;
export function fileInfo(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

export const identity = (info: Info) => `${info.dev}:${info.ino}`;

export async function checkParent(path: string, expected?: string) {
  const directory = dirname(path);
  let component = parse(directory).root;
  const parts = relative(component, directory).split(sep).filter(Boolean);
  for (const part of parts) {
    component = join(component, part);
    const info = await fileInfo(component);
    if (!info?.isDirectory() || info.isSymbolicLink()) throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
  }
  const info = await fileInfo(directory);
  if (!info?.isDirectory() || relative(directory, await realpath(directory)) ||
      (expected && identity(info) !== expected)) throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
  return identity(info);
}

async function checkTarget(path: string, overwrite: boolean) {
  const target = await fileInfo(path);
  if (!target) return;
  if (!target.isFile() || target.isSymbolicLink()) throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
  if (!overwrite) throw new DownloadError('DOWNLOAD_TARGET_EXISTS');
}

export type StagingFile = { directory: string; directoryId: string; parentId: string; fileId: string };
const partialPath = (stage: StagingFile) => join(stage.directory, 'payload.part');

export async function checkSpace(target: string, remainingBytes: number) {
  const info = await statfs(dirname(target), { bigint: true });
  if (BigInt(remainingBytes) > info.bsize * info.bavail) throw new DownloadError('DOWNLOAD_DISK_FULL');
}

export async function createStage(job: FileDestination): Promise<StagingFile> {
  const parentId = await checkParent(job.targetPath);
  await checkTarget(job.targetPath, job.overwrite);
  await checkSpace(job.targetPath, job.sizeBytes);
  const directory = await mkdtemp(join(dirname(job.targetPath), '.deskbeacon-download-'));
  try {
    const directoryId = await checkParent(join(directory, 'payload.part'));
    const file = await open(join(directory, 'payload.part'), 'wx', 0o600);
    try {
      return { directory, directoryId, parentId, fileId: identity(await file.stat({ bigint: true })) };
    } finally {
      await file.close();
    }
  } catch (error) {
    await rmdir(directory).catch(() => {});
    throw error;
  }
}

async function checkStage(job: FileDestination, stage: StagingFile) {
  if (dirname(stage.directory) !== dirname(job.targetPath) || !basename(stage.directory).startsWith('.deskbeacon-download-'))
    throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
  await checkParent(job.targetPath, stage.parentId);
  await checkParent(partialPath(stage), stage.directoryId);
  const info = await fileInfo(partialPath(stage));
  if (info && (!info.isFile() || info.isSymbolicLink() || identity(info) !== stage.fileId))
    throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
  return info;
}

export async function openStage(job: FileDestination, stage: StagingFile) {
  if (!(await checkStage(job, stage))) throw new DownloadError('DOWNLOAD_PARTIAL_MISSING');
  const file = await open(partialPath(stage), 'r+');
  if (identity(await file.stat({ bigint: true })) === stage.fileId) return file;
  await file.close();
  throw new DownloadError('DOWNLOAD_PATH_UNSAFE');
}

export async function digestStage(file: FileHandle, signal: AbortSignal, hashes: Record<number, string>, rangeBytes: number) {
  const hash = createHash('sha256');
  let part = 0;
  let withinPart = 0;
  let rangeHash = createHash('sha256');
  const verifyRange = () => {
    if (rangeHash.digest('hex') !== hashes[part++]) throw new DownloadError('DOWNLOAD_HASH_MISMATCH');
    rangeHash = createHash('sha256');
    withinPart = 0;
  };
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false, signal })) {
    hash.update(chunk);
    for (let index = 0; index < chunk.length;) {
      const count = Math.min(rangeBytes - withinPart, chunk.length - index);
      rangeHash.update(chunk.subarray(index, index + count));
      withinPart += count;
      index += count;
      if (withinPart === rangeBytes) verifyRange();
    }
  }
  if (withinPart || part === 0) verifyRange();
  return hash.digest('hex');
}

export async function publishStage(job: FileDestination, stage: StagingFile) {
  await checkStage(job, stage);
  await checkTarget(job.targetPath, job.overwrite);
  if (job.overwrite) await rename(partialPath(stage), job.targetPath);
  else await link(partialPath(stage), job.targetPath);
}

export async function alreadyPublished(job: RemoteDownloadJob, stage: StagingFile, digest: string, signal: AbortSignal) {
  await checkParent(job.targetPath, stage.parentId);
  const target = await fileInfo(job.targetPath);
  if (!target?.isFile() || identity(target) !== stage.fileId || target.size !== BigInt(job.sizeBytes)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(job.targetPath, { signal })) hash.update(chunk);
  return hash.digest('hex') === digest;
}

export async function removeStage(job: FileDestination, stage: StagingFile) {
  if (await checkStage(job, stage)) await unlink(partialPath(stage));
  await rmdir(stage.directory);
}

export async function readDownloadRange(job: RemoteDownloadJob, lease: RemoteDownloadLease, file: FileHandle,
  start: number, end: number, signal: AbortSignal, onBytes: (bytes: number) => void) {
  const range = job.sizeBytes > 0 ? { range: `bytes=${start}-${end}` } : {};
  const requestAbort = new AbortController();
  const requestSignal = AbortSignal.any([signal, requestAbort.signal]);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const resetTimeout = () => {
    clearTimeout(idle);
    idle = setTimeout(() => requestAbort.abort(), 20_000);
  };
  resetTimeout();
  let body: Readable | null | undefined;
  const hash = createHash('sha256');
  try {
    const response = await networkFetch(lease.url, {
      headers: { 'if-match': job.etag, 'accept-encoding': 'identity', ...(job.sizeBytes > 0 ? range : {}) } as Record<string, string>,
      redirect: 'error', signal: requestSignal, compress: false,
    }).catch(() => { throw new DownloadError('DOWNLOAD_NETWORK', true); });
    body = response.body as Readable | null;
    if (response.status === 401 || response.status === 403 ||
        (response.status === 400 && Date.now() >= lease.expiresAt - 1_000))
      throw new DownloadError('DOWNLOAD_LEASE_REJECTED', true);
    if (response.status === 429 || response.status >= 500) throw new DownloadError('DOWNLOAD_NETWORK', true);
    if (response.status === 412) throw new DownloadError('DOWNLOAD_ETAG_MISMATCH');
    const length = end - start + 1;
    if (response.status !== (range.range ? 206 : 200)) throw new DownloadError('DOWNLOAD_HTTP_STATUS');
    if (response.headers.get('etag') !== job.etag) throw new DownloadError('DOWNLOAD_ETAG_MISMATCH');
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && declaredLength !== String(length)) throw new DownloadError('DOWNLOAD_SIZE_MISMATCH');
    if (range.range && response.headers.get('content-range') !== `bytes ${start}-${end}/${job.sizeBytes}`)
      throw new DownloadError('DOWNLOAD_RANGE_INVALID');
    let offset = start;
    const reader = body?.[Symbol.asyncIterator]();
    while (reader) {
      const chunk = await reader.next().catch(() => { throw new DownloadError('DOWNLOAD_NETWORK', true); });
      if (chunk.done) break;
      const value: Buffer = chunk.value;
      resetTimeout();
      if (offset + value.byteLength > end + 1) throw new DownloadError('DOWNLOAD_RANGE_INVALID');
      hash.update(value);
      for (let written = 0; written < value.byteLength;) {
        signal.throwIfAborted();
        const result = await file.write(value, written, value.byteLength - written, offset);
        if (!result.bytesWritten) throw new DownloadError('DOWNLOAD_DISK_WRITE');
        written += result.bytesWritten;
        offset += result.bytesWritten;
        onBytes(result.bytesWritten);
      }
    }
    if (offset !== end + 1) throw new DownloadError('DOWNLOAD_NETWORK', true);
    return hash.digest('hex');
  } finally {
    clearTimeout(idle);
    body?.destroy();
  }
}
