import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { RemoteDownloads } from '../dist/remote-download.js';
import { createStage, digestStage, localTarget, openStage, publishStage, removeStage } from '../dist/remote-download-file.js';

const MiB = 1024 ** 2;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const jobAt = (targetPath, bytes) => ({
  targetPath, overwrite: false, deviceId: 'download-fixture', grantId: 'owner-grant',
  sizeBytes: bytes.length, expectedSha256: hash(bytes), etag: '"file-etag"',
  downloadId: randomUUID(), transferId: randomUUID(), expiresAt: Date.now() + 30_000,
});

test('atomic no-clobber publish and rejection of link parents and checked range changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dbx-download-path-'));
  try {
    const real = join(directory, 'real');
    await mkdir(real);
    const alias = join(directory, 'alias');
    await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => localTarget('relative.bin'), { code: 'DOWNLOAD_PATH_INVALID' });
    await assert.rejects(createStage(jobAt(join(alias, 'target.bin'), Buffer.from('a'))), { code: 'DOWNLOAD_PATH_UNSAFE' });
    const job = jobAt(join(real, 'target.bin'), Buffer.from('abcde'));
    const stage = await createStage(job);
    const file = await openStage(job, stage);
    try {
      await file.writeFile('abcde');
      const good = { 0: hash('abc'), 1: hash('de') };
      assert.equal(await digestStage(file, new AbortController().signal, good, 3), job.expectedSha256);
      await file.write(Buffer.from('x'), 0, 1, 4);
      await assert.rejects(digestStage(file, new AbortController().signal, good, 3), { code: 'DOWNLOAD_HASH_MISMATCH' });
    } finally { await file.close(); }
    await writeFile(job.targetPath, 'existing');
    await assert.rejects(publishStage(job, stage), { code: 'DOWNLOAD_TARGET_EXISTS' });
    assert.equal(await readFile(job.targetPath, 'utf8'), 'existing');
    await removeStage(job, stage);
    assert.deepEqual(await readdir(real), ['target.bin']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('resume retains verified ranges, renews links and rejects cross-grant status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dbx-download-resume-'));
  const bytes = Buffer.alloc(24 * MiB, 7);
  const job = jobAt(join(directory, 'download.bin'), bytes);
  const requested = [];
  let resumed = false;
  let links = 0;
  const http = createServer((request, response) => {
    assert.equal(request.headers['if-match'], job.etag);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
    requested.push({ resumed, start: Number(start) });
    const chunk = bytes.subarray(Number(start), Number(end) + 1);
    response.writeHead(206, { etag: job.etag, 'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'content-length': chunk.length });
    if (resumed || start === '0') response.end(chunk);
    else response.write(chunk.subarray(0, 4096));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  let db;
  let manager;
  const local = () => {
    db = new DatabaseSync(join(directory, 'local.sqlite'));
    return new RemoteDownloads(db, job.deviceId,
      async () => ({ url: `http://127.0.0.1:${http.address().port}/fixture?test-lease=${++links}`, expiresAt: Date.now() + 5000 }),
      () => {});
  };
  const progress = () => manager.command({ action: 'status', downloadId: job.downloadId, grantId: job.grantId }).progress;
  async function until(predicate) {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'Progress deadline: ' + JSON.stringify(progress()));
      await delay(40);
    }
  }
  try {
    manager = local();
    manager.setConnected(true);
    assert.equal(manager.command({ action: 'start', job }).progress.status, 'queued');
    assert.throws(() => manager.command({ action: 'status', downloadId: job.downloadId, grantId: 'foreign-grant' }),
      { code: 'REMOTE_DOWNLOAD_NOT_FOUND' });
    await until(() => {
      const row = db.prepare('SELECT body FROM remote_downloads WHERE id=?').get(job.downloadId);
      return Boolean(JSON.parse(row.body).finished[0]);
    });
    assert.ok(requested.some(range => range.start !== 0));
    await manager.stop();
    db.close();
    resumed = true;
    manager = local();
    manager.setConnected(true);
    await until(() => progress().status === 'completed');
    assert.equal(progress().sha256, job.expectedSha256);
    assert.equal(hash(await readFile(job.targetPath)), job.expectedSha256);
    assert.equal(requested.filter(range => range.start === 0).length, 1);
    assert.ok(requested.some(range => range.resumed && range.start > 0));
    assert.ok(links >= 3);
    assert.doesNotMatch(db.prepare('SELECT body FROM remote_downloads WHERE id=?').get(job.downloadId).body, /test-lease/);
  } finally {
    await manager?.stop();
    db?.close();
    const closed = once(http, 'close');
    http.close();
    http.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
