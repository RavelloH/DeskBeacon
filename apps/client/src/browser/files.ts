import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { dataDir } from '../config-store.js';
import { checkParent, createStage, fileInfo, identity, localTarget, openStage, publishStage, removeStage } from '../remote-download-file.js';
import { section } from './format.js';
import { browserError } from './provider.js';

const FILE_LIMIT = 32 * 1024 ** 2;
const SESSION_UPLOAD_LIMIT = 2 * FILE_LIMIT;
const publicName = /^[^\x00-\x1f\x7f\\/:*?"<>|]{1,255}$/;
type Receipt = { id: string; tabId: string; name: string; path: string; version: string; sizeBytes: number };

function inside(directory: string, file: string) {
  const suffix = relative(directory, file);
  return !isAbsolute(suffix) && !/^\.\.(?:[\\/]|$)/.test(suffix);
}

async function source(path: string) {
  await checkParent(path);
  const info = await fileInfo(path);
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > BigInt(FILE_LIMIT))
    throw browserError('BROWSER_FILE_UNAVAILABLE', 'Select a regular file of at most 32 MiB');
  return { version: identity(info) + ':' + info.mtimeNs, sizeBytes: Number(info.size) };
}

async function copyVerified(path: string, format: { version: string; sizeBytes: number }, output: FileHandle, signal: AbortSignal) {
  const input = await open(path, 'r');
  try {
    const initial = await input.stat({ bigint: true });
    const version = identity(initial) + ':' + initial.mtimeNs;
    if (version !== format.version || initial.size !== BigInt(format.sizeBytes))
      throw browserError('BROWSER_FILE_CHANGED', 'The selected file changed');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(128 * 1024);
    for (let offset = 0; offset < format.sizeBytes;) {
      signal.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, format.sizeBytes - offset), offset);
      if (!bytesRead) throw browserError('BROWSER_FILE_CHANGED', 'The selected file changed');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      await output.writeFile(chunk);
      offset += bytesRead;
    }
    const final = await input.stat({ bigint: true });
    if (initial.size !== final.size || initial.mtimeNs !== final.mtimeNs)
      throw browserError('BROWSER_FILE_CHANGED', 'The selected file changed');
    return hash.digest('hex');
  } finally {
    await input.close();
  }
}

export class BrowserFiles {
  private readonly downloads = new Map<string, Receipt>();
  private uploads = 0;
  private uploadBytes = 0;
  constructor(private readonly directory: string) {}

  async observe(tabId: string, result: CallToolResult) {
    for (const line of section(result, /^Events$/).split('\n').slice(0, 32)) {
      const match = /^- Downloaded file (.{1,255}) to "([^"]{1,4096})"$/.exec(line);
      if (!match) continue;
      const name = match[1]!, path = match[2]!;
      if (!publicName.test(name) || !isAbsolute(path) || relative(this.directory, dirname(path)) ||
          !publicName.test(basename(path)) || this.downloads.size >= 24 ||
          [...this.downloads.values()].some(item => item.path === path)) continue;
      const file = await source(path).catch(() => undefined);
      if (!file) continue;
      const id = randomUUID();
      this.downloads.set(id, { id, tabId, name, path, ...file });
    }
  }

  list(tabId: string) {
    return { downloads: [...this.downloads.values()].filter(item => item.tabId === tabId)
      .map(({ id, name, sizeBytes }) => ({ downloadId: id, filename: name, sizeBytes })) };
  }

  async prepareUpload(requestPath: string, signal: AbortSignal) {
    const path = localTarget(requestPath);
    if (inside(await realpath(dataDir), path))
      throw browserError('BROWSER_FILE_FORBIDDEN', 'Choose a file outside the DeskBeacon state directory');
    const name = basename(path);
    if (!publicName.test(name)) throw browserError('BROWSER_FILE_UNAVAILABLE', 'The file name is unavailable for browser upload');
    const format = await source(path);
    if (this.uploads >= 8 || this.uploadBytes + format.sizeBytes > SESSION_UPLOAD_LIMIT)
      throw browserError('BROWSER_FILE_LIMIT', 'Close the browser session to clear staged uploads');
    const directory = await mkdtemp(join(this.directory, 'upload-'));
    const stagedPath = join(directory, name);
    try {
      const output = await open(stagedPath, 'wx', 0o600);
      try {
        const sha256 = await copyVerified(path, format, output, signal);
        this.uploads++;
        this.uploadBytes += format.sizeBytes;
        return { stagedPath, sizeBytes: format.sizeBytes, sha256 };
      } finally { await output.close(); }
    } catch (error) {
      await unlink(stagedPath).catch(() => {});
      await rmdir(directory).catch(() => {});
      throw error;
    }
  }

  async save(tabId: string, id: string, targetPath: string, overwrite: boolean, expectedSha256: string | undefined, signal: AbortSignal) {
    const item = this.downloads.get(id);
    if (!item || item.tabId !== tabId) throw browserError('BROWSER_DOWNLOAD_NOT_FOUND', 'Select a completed download in this tab');
    const target = { targetPath: localTarget(targetPath), overwrite, sizeBytes: item.sizeBytes };
    if (inside(await realpath(dataDir), target.targetPath))
      throw browserError('BROWSER_FILE_FORBIDDEN', 'Choose a destination outside the DeskBeacon state directory');
    const stage = await createStage(target);
    try {
      const output = await openStage(target, stage);
      let sha256;
      try {
        sha256 = await copyVerified(item.path, item, output, signal);
        if (expectedSha256 && expectedSha256 !== sha256)
          throw browserError('BROWSER_DOWNLOAD_HASH_MISMATCH', 'Downloaded content does not match the expected SHA-256');
        await output.sync();
      } finally { await output.close(); }
      signal.throwIfAborted();
      await publishStage(target, stage);
      return { downloadId: id, path: target.targetPath, sizeBytes: item.sizeBytes, sha256 };
    } finally {
      await removeStage(target, stage).catch(() => {});
    }
  }
}
