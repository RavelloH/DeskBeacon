import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MiB = 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function rpcBody(raw) {
  const line = raw.split(/\r?\n/).find(row => row.startsWith('data: '));
  return JSON.parse(line ? line.slice(6) : raw).result?.structuredContent;
}

async function r2(link, options = {}) {
  try {
    return await fetch(link.url, {
      method: link.method, headers: link.headers, signal: AbortSignal.timeout(300_000),
      redirect: 'error', ...options,
    });
  } catch (error) {
    const code = error.cause?.code ?? error.name;
    throw Error('Request to test R2 failed: ' + (/^[A-Z][A-Za-z0-9_]{1,40}$/.test(code) ? code : 'IO_ERROR'));
  }
}

async function drain(response) {
  const body = await response.text();
  return /<Code>([a-zA-Z0-9]+)<\/Code>/.exec(body)?.[1] ?? null;
}

function assertR2(response, status, action) {
  assert.equal(response.status, status, action + ' returned an unexpected R2 status');
}

export async function runRemoteTransferE2e({ request, secondAgent, deviceId, daemon, scratch, evidencePath, large, expiry }) {
  let id = 2000;
  const created = new Set();
  const evidence = [];
  const remote = async (action, args = {}, { error, token } = {}) => {
    const started = performance.now();
    const answer = await (token === 'second' ? secondAgent : request)(
      'tools/call', { name: 'remote_transfer', arguments: { action, args } }, ++id,
    );
    const data = rpcBody(answer.raw);
    assert.equal(answer.status, 200, action);
    assert.ok(data, action + ' missing structured response');
    evidence.push({
      action, code: data.code ?? null, elapsedMs: Math.round(performance.now() - started),
      ...(data.upstreamCode && { upstreamCode: data.upstreamCode, upstreamStatus: data.upstreamStatus }),
    });
    if (error) assert.equal(data.code, error, action);
    else assert.ok(!data.isError, action + ': ' + (data.code ?? 'unexpected error') + (data.upstreamCode ? '/' + data.upstreamCode : ''));
    if (action === 'create' && data.transferId) created.add(data.transferId);
    return data;
  };

  async function create(description, options) {
    return remote('create', {
      filename: '测试-' + randomUUID() + '.bin', description, ttlSeconds: 3600, ...options,
    });
  }

  try {
    const contents = randomBytes(32);
    const hash = digest(contents);
    const put = await create('Single PUT and Range test', {
      sizeBytes: contents.length, sha256: hash, retention: 'retain', idempotencyKey: randomUUID(),
    });
    const transferId = put.transferId;
    assert.equal(put.uploadMode, 'put');
    const signed = new URL(put.upload.url).searchParams.get('X-Amz-SignedHeaders')?.split(';');
    assert.ok(signed?.includes('if-none-match') && signed.includes('content-length'));
    const missingHeader = { ...put.upload.headers };
    delete missingHeader['if-none-match'];
    const invalidPut = await r2(put.upload, { headers: missingHeader, body: contents });
    assertR2(invalidPut, 403, 'PUT missing signed condition');
    await drain(invalidPut);
    const short = contents.subarray(0, -1);
    const wrongSize = await r2(put.upload, {
      headers: { ...put.upload.headers, 'content-length': String(short.length) }, body: short,
    });
    assertR2(wrongSize, 403, 'PUT with a changed declared length');
    await drain(wrongSize);
    const renewed = await remote('upload_urls', { transferId });
    assertR2(await r2(renewed.upload, { body: contents }), 200, 'Signed PUT');
    const duplicatePut = await r2(put.upload, { body: contents });
    assertR2(duplicatePut, 412, 'Conditional replay');
    await drain(duplicatePut);
    const ready = await remote('complete', { transferId, phase: 'upload' });
    assert.equal(ready.actualBytes, contents.length);
    assert.equal(ready.uploadVerification.sha256, 'declared');
    await remote('status', { transferId }, { error: 'REMOTE_TRANSFER_NOT_FOUND', token: 'second' });
    const first = await remote('download', { transferId, mode: 'url' });
    const resume = await remote('download', { transferId, mode: 'url', downloadId: first.downloadId });
    assert.equal(resume.downloadId, first.downloadId);
    const range = await r2(resume, { headers: { ...resume.headers, range: 'bytes=0-7' } });
    assertR2(range, 206, 'Signed range GET');
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), contents.subarray(0, 8));
    const wrongEtag = await r2(resume, { headers: { 'if-match': '"00000000000000000000000000000000"' } });
    assertR2(wrongEtag, 403, 'GET with a changed signed ETag');
    await drain(wrongEtag);
    const full = await r2(resume);
    assertR2(full, 200, 'Complete signed GET');
    assert.equal(digest(Buffer.from(await full.arrayBuffer())), hash);

    await remote('complete', {
      transferId, downloadId: first.downloadId, phase: 'download', result: 'succeeded',
      receivedBytes: contents.length, sha256: '0'.repeat(64),
    }, { error: 'REMOTE_DOWNLOAD_MISMATCH' });

    const second = await remote('download', { transferId, mode: 'url' });
    assert.notEqual(second.downloadId, first.downloadId);
    const target = join(scratch, 'verified-device-download.bin');
    const temporary = target + '.part';
    const program = [
      'const fs=require("node:fs/promises");const crypto=require("node:crypto");',
      '(async()=>{',
      'const response=await fetch(process.env.DBX_R2_URL,{headers:{"if-match":process.env.DBX_R2_ETAG}});',
      'if(!response.ok)throw Error("TEST_GET_"+response.status);',
      'const bytes=Buffer.from(await response.arrayBuffer());',
      'if(bytes.length!==Number(process.env.DBX_R2_SIZE)||crypto.createHash("sha256").update(bytes).digest("hex")!==process.env.DBX_R2_HASH)throw Error("TEST_INTEGRITY");',
      'await fs.writeFile(process.env.DBX_TEMP,bytes,{flag:"wx"});',
      'await fs.link(process.env.DBX_TEMP,process.env.DBX_TARGET);await fs.unlink(process.env.DBX_TEMP);',
      'console.log("device-verified");',
      '})().catch(error=>{console.error(error.message);process.exitCode=1;});',
    ].join('');
    const operation = await request('tools/call', {
      name: 'exec_foreground',
      arguments: {
        deviceId, description: 'Download and verify synthetic R2 bytes on the test device', timeoutMs: 20_000,
        command: {
          mode: 'program', program: process.execPath, args: ['-e', program], cwd: scratch,
          env: {
            DBX_R2_URL: second.url, DBX_R2_ETAG: second.headers['if-match'],
            DBX_R2_SIZE: String(contents.length), DBX_R2_HASH: hash,
            DBX_TEMP: temporary, DBX_TARGET: target,
          },
        },
      },
    }, ++id);
    const deviceResult = rpcBody(operation.raw);
    assert.equal(deviceResult?.data?.exitCode, 0, 'Device must retrieve and verify actual R2 bytes');
    assert.match(deviceResult.outputPreview, /device-verified/);
    assert.equal((await stat(target)).size, contents.length);

    for (const session of [first, second]) {
      const complete = await remote('complete', {
        transferId, downloadId: session.downloadId, phase: 'download', result: 'succeeded',
        receivedBytes: contents.length, sha256: hash,
      });
      assert.equal(complete.status, 'ready');
      assert.equal(complete.download.verification, 'report-only');
    }
    const deletion = await remote('delete', { transferId });
    assert.ok(['deleted', 'deleting'].includes(deletion.status));
    const gone = await r2(first);
    assert.ok([404, 412].includes(gone.status), 'Object remains downloadable after deletion');
    await drain(gone);
    assert.equal((await stat(target)).size, contents.length);
    await unlink(target);
    console.log('PASS real R2 PUT, signed size and conditions, Range, renewals, explicit confirmation and device verification');

    const empty = await create('Zero-byte put', { sizeBytes: 0 });
    assertR2(await r2(empty.upload, { body: Buffer.alloc(0) }), 200, 'Zero-byte PUT');
    const emptyGet = await remote('download', { transferId: empty.transferId });
    const response = await r2(emptyGet);
    assertR2(response, 200, 'Zero-byte GET');
    assert.equal((await response.arrayBuffer()).byteLength, 0);
    const consumed = await remote('complete', {
      transferId: empty.transferId, phase: 'download', downloadId: emptyGet.downloadId, result: 'succeeded', receivedBytes: 0,
    });
    assert.ok(['deleted', 'deleting'].includes(consumed.status));
    console.log('PASS real R2 empty upload with implicit upload completion and after-download cleanup');

    const aborted = await create('Abort an incomplete multipart upload', { sizeBytes: 32, uploadMode: 'multipart' });
    const part = await remote('upload_urls', { transferId: aborted.transferId, partNumbers: [1] });
    await remote('complete', { transferId: aborted.transferId, phase: 'upload' }, { error: 'REMOTE_UPLOAD_INCOMPLETE' });
    await remote('delete', { transferId: aborted.transferId }, { error: 'REMOTE_TRANSFER_CONFLICT' });
    await remote('delete', { transferId: aborted.transferId, force: true });
    const latePart = await r2(part.parts[0], { body: contents });
    assertR2(latePart, 404, 'UploadPart after Abort');
    await drain(latePart);
    console.log('PASS real R2 multipart missing part, active delete conflict, abort and late part rejection');

    const smallMultipart = await create('Complete a small multipart upload', { sizeBytes: contents.length, uploadMode: 'multipart' });
    const multipartId = smallMultipart.transferId;
    const signedPart = await remote('upload_urls', { transferId: multipartId, partNumbers: [1] });
    const partResponse = await r2(signedPart.parts[0], { body: contents });
    assertR2(partResponse, 200, 'Upload a small final part');
    const receivedParts = await remote('status', { transferId: multipartId });
    assert.deepEqual(receivedParts.presentPartNumbers, [1]);
    const multipartDone = await remote('complete', { transferId: multipartId, phase: 'upload' });
    assert.equal(multipartDone.actualBytes, contents.length);
    await remote('delete', { transferId: multipartId });
    console.log('PASS real R2 multipart ListParts and completion');

    await testLogCanary({ request, deviceId, daemon, evidence });
    if (expiry) await testExpiry({ create, remote, evidence });
    if (large) await largeTransfer({ create, remote, scratch, evidence });
  } finally {
    for (const transferId of created) {
      try { await remote('delete', { transferId, force: true }); }
      catch (error) { evidence.push({ cleanup: 'failed', transferId, reason: error.message.split('\n')[0] }); }
    }
    if (evidencePath) await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx' });
  }
}

async function largeTransfer({ create, remote, scratch, evidence }) {
  const sizeBytes = 512 * MiB;
  const filename = join(scratch, 'synthetic-512mib.bin');
  const digestCalc = createHash('sha256');
  const file = await open(filename, 'wx');
  try {
    for (let offset = 0; offset < sizeBytes; offset += 8 * MiB) {
      const chunk = randomBytes(8 * MiB);
      digestCalc.update(chunk);
      await file.write(chunk);
    }
  } finally {
    await file.close();
  }
  const sha256 = digestCalc.digest('hex');
  const started = Date.now();
  const record = await create('Real 512 MiB multipart test', { sizeBytes, sha256, uploadMode: 'multipart' });
  const { transferId, totalParts } = record;
  for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
    const startedPart = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      const { parts: [part] } = await remote('upload_urls', { transferId, partNumbers: [partNumber] });
      const body = createReadStream(filename, { start: part.offsetBytes, end: part.offsetBytes + part.lengthBytes - 1 });
      try {
        const response = await r2(part, { body, duplex: 'half' });
        if (!response.ok) await drain(response);
        assertR2(response, 200, 'Real UploadPart ' + part.partNumber);
        break;
      } catch (error) {
        body.destroy();
        evidence.push({ partNumber, attempt, uploadError: error.message.split('\n')[0] });
        const observed = await remote('status', { transferId });
        if (observed.presentPartNumbers?.includes(partNumber)) break;
        if (attempt === 1) throw error;
      }
    }
    console.log('PASS real R2 part', partNumber + '/' + totalParts, Date.now() - startedPart + ' ms');
  }
  const uploaded = await remote('complete', { transferId, phase: 'upload' });
  assert.equal(uploaded.actualBytes, sizeBytes);
  const uploadMs = Date.now() - started;
  let download = await remote('download', { transferId });
  const downloading = Date.now();
  const received = createHash('sha256');
  let receivedBytes = 0;
  for (let offset = 0; offset < sizeBytes; offset += 64 * MiB) {
    const end = Math.min(sizeBytes, offset + 64 * MiB) - 1;
    download = await remote('download', { transferId, downloadId: download.downloadId });
    const response = await r2(download, { headers: { ...download.headers, range: 'bytes=' + offset + '-' + end } });
    assertR2(response, 206, 'Large range GET');
    for await (const chunk of response.body) {
      received.update(chunk);
      receivedBytes += chunk.byteLength;
    }
    assert.equal(receivedBytes, end + 1);
  }
  const actual = received.digest('hex');
  assert.equal(actual, sha256);
  assert.equal(receivedBytes, sizeBytes);
  const done = await remote('complete', {
    transferId, phase: 'download', downloadId: download.downloadId, result: 'succeeded', receivedBytes, sha256: actual,
  });
  assert.equal(done.status, 'deleted');
  await unlink(filename);
  const result = { sizeBytes, sha256, totalParts, uploadMs, downloadMs: Date.now() - downloading, peakRssBytes: process.resourceUsage().maxRSS * 1024 };
  evidence.push({ large: result });
  console.log('PASS real 512 MiB multipart upload and verified download hash', JSON.stringify(result));
}

async function testLogCanary({ request, deviceId, daemon, evidence }) {
  const canary = 'DBX-R2-SECRET-CANARY-594f';
  const url = 'https://example-account.r2.cloudflarestorage.com/fixture?X-Amz-Signature=' + canary;
  const command = { mode: 'program', program: process.execPath, args: ['-e',
    'process.stdout.write(process.argv[1].slice(0,15));setTimeout(()=>process.stdout.write(process.argv[1].slice(15)+"\\nend"),100);',
    url,
  ] };
  const call = async (name, args, id) => rpcBody((await request(
    'tools/call', { name, arguments: { deviceId, ...args } }, id,
  )).raw);
  const result = await call('exec_foreground', { description: 'Check signed URL capture redaction', command, timeoutMs: 5000 }, 2550);
  assert.equal(result?.data?.exitCode, 0);
  assert.ok(!JSON.stringify(result).includes(canary));
  assert.match(result.outputPreview, /\[redacted\]\s+end/);
  const original = daemon.final;
  let historical;
  try {
    daemon.final = function (opId, tool, result) {
      return original.call(this, opId, tool, tool === 'exec_foreground'
        ? { ...result, stdout: 'a'.repeat(8186) + url + '\nlegacy-result-end\n' }
        : result);
    };
    historical = await call('exec_foreground', {
      description: 'Check redaction at old client result frame boundaries',
      command: { ...command, args: ['-e', 'console.log("fixture")'] }, timeoutMs: 5000,
    }, 2551);
  } finally {
    daemon.final = original;
  }
  assert.equal(historical?.data?.exitCode, 0);
  const page = await call('operation_output', {
    operationId: historical.operationId, stream: 'stdout', byteOffset: 8170, maxBytes: 512,
  }, 2552);
  assert.ok(!JSON.stringify(page).includes(canary));
  assert.match(page.output, /\[redacted\]\s+legacy-result-end/);
  evidence.push({ credentialCanary: 'absent-in-mcp-output-and-do-history' });
  console.log('PASS credential canary removed from process output and old protocol frame boundaries');
}

async function testExpiry({ create, remote, evidence }) {
  const bytes = randomBytes(24);
  const late = await create('Late PUT after logical deletion', { sizeBytes: bytes.length, ttlSeconds: 25 });
  const transferId = late.transferId;
  const deleted = await remote('delete', { transferId, force: true });
  assert.equal(deleted.status, 'deleting');
  assertR2(await r2(late.upload, { body: bytes }), 200, 'In-flight signed PUT after logical deletion');
  await remote('complete', { transferId, phase: 'upload' }, { error: 'REMOTE_TRANSFER_CONFLICT' });
  const deadline = Date.parse(late.upload.expiresAt);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 2500));
  const expired = await r2(late.upload, { body: bytes });
  assertR2(expired, 403, 'Expired PUT URL');
  await drain(expired);
  await remote('upload_urls', { transferId }, { error: 'REMOTE_TRANSFER_EXPIRED' });
  evidence.push({ latePut: { transferId, deadline, verifiedNoNewUrls: true } });
  console.log('PASS real R2 late PUT remained logically deleted, the old signature expired, and renewal was refused');
}
