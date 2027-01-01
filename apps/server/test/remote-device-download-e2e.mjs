import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MiB = 1024 ** 2;

function rpcContent(answer) {
  assert.equal(answer.status, 200);
  const line = answer.raw.split(/\r?\n/).find(row => row.startsWith('data: '));
  const data = JSON.parse(line ? line.slice(6) : answer.raw).result?.structuredContent;
  assert.ok(data, 'MCP returned no structured content');
  return data;
}

export async function runDeviceDownloadE2e({ request, secondAgent, deviceId, daemon, scratch, restart }) {
  let id = 4000;
  const transfers = new Set();
  async function remote(action, args, invoke = request) {
    const data = rpcContent(await invoke('tools/call', { name: 'remote_transfer', arguments: { action, args } }, ++id));
    if (action !== 'create' && action !== 'download' && !data.isError)
      assert.doesNotMatch(JSON.stringify(data), /X-Amz-|cloudflarestorage\.com/);
    return data;
  }
  async function waitFor(query, predicate) {
    const deadline = Date.now() + 120_000;
    let last;
    while (Date.now() < deadline) {
      last = await query();
      if (predicate(last)) return last;
      if (last.download?.status === 'failed') throw Error('Unexpected download failure: ' + last.download.progress?.errorCode);
      await delay(300);
    }
    throw Error('Timed out waiting for device download: ' + JSON.stringify(last?.download ?? { code: last?.code }));
  }
  async function upload(size, sha256, retention = 'after_download') {
    const chunk = randomBytes(Math.min(size, MiB));
    const hash = createHash('sha256');
    for (let offset = 0; offset < size; offset += chunk.length) hash.update(chunk.subarray(0, size - offset));
    const expected = hash.digest('hex');
    const transfer = await remote('create', {
      filename: randomUUID() + '.bin', description: 'M8 download synthetic data',
      sizeBytes: size, sha256: sha256 ?? expected, retention, ttlSeconds: 1800,
    });
    assert.ok(!transfer.isError, 'Create: ' + (transfer.code ?? ''));
    transfers.add(transfer.transferId);
    const body = size ? (async function* () {
      for (let offset = 0; offset < size; offset += chunk.length) yield chunk.subarray(0, size - offset);
    })() : Buffer.alloc(0);
    const response = await fetch(transfer.upload.url, {
      method: 'PUT', headers: transfer.upload.headers, body, duplex: 'half', redirect: 'error', signal: AbortSignal.timeout(300_000),
    }).catch(() => { throw Error('Synthetic R2 upload failed'); });
    assert.equal(response.status, 200, 'Synthetic R2 upload');
    const result = await remote('complete', { transferId: transfer.transferId, phase: 'upload' });
    assert.equal(result.status, 'ready', 'R2 upload was verified');
    return { transferId: transfer.transferId, expected };
  }
  function start(transferId, targetPath, overwrite = false) {
    return { transferId, mode: 'device', deviceId, targetPath, overwrite, idempotencyKey: randomUUID() };
  }
  try {
    const large = await upload(128 * MiB);
    const args = start(large.transferId, join(scratch, 'large.bin'));
    const startedAt = performance.now();
    const admitted = await remote('download', args);
    const admissionMs = Math.round(performance.now() - startedAt);
    assert.equal(admitted.download?.status, 'queued', admitted.code);
    assert.ok(admissionMs < 3000, 'MCP waited for background data');
    assert.doesNotMatch(JSON.stringify(admitted), /X-Amz-|cloudflarestorage\.com/);
    const selector = { transferId: large.transferId, downloadId: admitted.downloadId };
    assert.equal((await remote('status', selector, secondAgent)).code, 'REMOTE_TRANSFER_NOT_FOUND');
    assert.equal((await remote('complete', { ...selector, phase: 'download', result: 'succeeded',
      receivedBytes: 128 * MiB, sha256: large.expected })).code, 'REMOTE_TRANSFER_CONFLICT');
    const sample = await waitFor(() => remote('status', selector), result => {
      const progress = result.download?.progress;
      return progress?.receivedBytes >= 27 * MiB && progress.status === 'downloading' &&
        progress.bytesPerSecond > 0 && progress.etaSeconds > 0;
    });
    const fgAt = performance.now();
    const foreground = rpcContent(await request('tools/call', { name: 'exec_foreground', arguments: {
      deviceId, description: 'Verify foreground is independent of the download', timeoutMs: 5000,
      command: { mode: 'program', program: process.execPath, args: ['-e', 'console.log(42)'] },
    } }, ++id));
    const foregroundMs = Math.round(performance.now() - fgAt);
    assert.equal(foreground.status, 'completed', foreground.code);
    assert.match(foreground.outputPreview, /42/);
    assert.equal((await remote('status', selector)).download?.status, 'downloading');
    daemon = await restart();
    const resumed = await waitFor(() => remote('status', selector), result =>
      result.download?.progress?.status === 'downloading' && result.download.progress.receivedBytes >= 24 * MiB);
    const done = await waitFor(() => remote('status', selector), result => result.download?.status === 'completed');
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(args.targetPath)) hash.update(bytes);
    assert.equal(hash.digest('hex'), large.expected);
    assert.equal((await stat(args.targetPath)).size, 128 * MiB);
    assert.equal(done.download.verifiedSha256, large.expected);
    assert.ok(['deleting', 'deleted'].includes(done.status));
    assert.equal((await remote('download', args)).downloadId, admitted.downloadId);
    console.log('PASS native R2 download, foreground overlap, restart and SHA-256', JSON.stringify({
      admissionMs, foregroundMs, downloadBytes: 128 * MiB,
      sampled: sample.download.progress, resumed: resumed.download.progress,
    }));

    const empty = await upload(0, undefined, 'retain');
    const existing = join(scratch, 'existing.bin');
    await writeFile(existing, 'keep');
    const kept = await remote('download', start(empty.transferId, existing));
    const rejection = await waitFor(() => remote('status', { transferId: empty.transferId, downloadId: kept.downloadId }),
      result => result.download?.status === 'failed');
    assert.equal(rejection.download.progress.errorCode, 'DOWNLOAD_TARGET_EXISTS');
    assert.equal(await readFile(existing, 'utf8'), 'keep');
    const overwritten = await remote('download', start(empty.transferId, existing, true));
    await waitFor(() => remote('status', { transferId: empty.transferId, downloadId: overwritten.downloadId }),
      result => result.download?.status === 'completed');
    assert.equal((await stat(existing)).size, 0);
    console.log('PASS no clobber by default and zero-byte overwrite after verification');

    const mismatch = await upload(64, '0'.repeat(64));
    const badPath = join(scratch, 'bad.bin');
    const bad = await remote('download', start(mismatch.transferId, badPath));
    const rejected = await waitFor(() => remote('status', { transferId: mismatch.transferId, downloadId: bad.downloadId }),
      result => result.download?.status === 'failed');
    assert.equal(rejected.download.progress.errorCode, 'DOWNLOAD_HASH_MISMATCH');
    assert.equal(rejected.status, 'ready', 'Verification failure retains the source object');
    await assert.rejects(stat(badPath), { code: 'ENOENT' });

    const cancel = await upload(32 * MiB);
    const cancelledPath = join(scratch, 'cancel.bin');
    const pending = await remote('download', start(cancel.transferId, cancelledPath));
    const cancelSelector = { transferId: cancel.transferId, downloadId: pending.downloadId };
    const cancelled = await remote('cancel', cancelSelector);
    assert.equal(cancelled.download.status, 'cancelled');
    assert.equal(cancelled.status, 'ready');
    await assert.rejects(stat(cancelledPath), { code: 'ENOENT' });
    await waitFor(async () => readdir(scratch), files => files.every(file => !file.startsWith('.deskbeacon-download-')));
    console.log('PASS mismatch and cancellation preserve R2 and never publish a partial file');
  } finally {
    for (const transferId of transfers) await remote('delete', { transferId, force: true });
  }
}
