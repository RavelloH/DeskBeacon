import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function runCrossDeviceE2e({ request, deviceId, scratch, evidencePath }) {
  assert.ok(process.send, 'Cross-device test requires a trusted local IPC coordinator');
  let id = 3500;
  const invoke = async (name, args) => {
    const answer = await request('tools/call', { name, arguments: args }, ++id);
    const data = answer.raw.split(/\r?\n/).find(line => line.startsWith('data: '));
    const result = JSON.parse(data ? data.slice(6) : answer.raw).result?.structuredContent;
    assert.equal(answer.status, 200);
    assert.ok(result && !result.isError, name + ' failed: ' + result?.code);
    return result;
  };
  const remote = (action, args) => invoke('remote_transfer', { action, args });
  const source = join(scratch, 'cross-source.bin');
  const bytes = randomBytes(32 * 1024);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(source, bytes, { flag: 'wx' });
  const transfer = await remote('create', {
    filename: 'cross-' + randomUUID() + '.bin',
    description: 'Verify ASUS and an authorized second device', sizeBytes: bytes.length,
    sha256, retention: 'retain', ttlSeconds: 600,
  });
  const transferId = transfer.transferId;
  let evidence;
  try {
    const program = [
      'const fs=require("node:fs/promises");const crypto=require("node:crypto");',
      '(async()=>{const bytes=await fs.readFile(process.env.DBX_SOURCE);',
      'const sha256=crypto.createHash("sha256").update(bytes).digest("hex");',
      'if(sha256!==process.env.DBX_SHA256)throw Error("HASH");',
      'const res=await fetch(process.env.DBX_LINK,{method:"PUT",headers:JSON.parse(process.env.DBX_HEADERS),body:bytes});',
      'if(!res.ok)throw Error("R2_PUT_"+res.status);console.log(JSON.stringify({sha256,bytes:bytes.length}));',
      '})().catch(error=>{console.error(error.message);process.exitCode=1;});',
    ].join('');
    const uploaded = await invoke('exec_foreground', {
      deviceId, description: 'ASUS uploads a synthetic fixture to the private test bucket', timeoutMs: 30_000,
      command: { mode: 'program', program: process.execPath, args: ['-e', program], cwd: scratch, env: {
        DBX_SOURCE: source, DBX_SHA256: sha256, DBX_LINK: transfer.upload.url, DBX_HEADERS: JSON.stringify(transfer.upload.headers),
      } },
    });
    assert.equal(uploaded.data.exitCode, 0);
    const sourceReadback = JSON.parse(uploaded.outputPreview);
    assert.deepEqual(sourceReadback, { sha256, bytes: bytes.length });
    await remote('complete', { transferId, phase: 'upload' });

    const agentLink = await remote('download', { transferId });
    const agentGet = await fetch(agentLink.url, {
      headers: agentLink.headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
    }).catch(() => { throw Error('Agent GET failed'); });
    assert.equal(agentGet.status, 200);
    const agentBytes = Buffer.from(await agentGet.arrayBuffer());
    assert.equal(createHash('sha256').update(agentBytes).digest('hex'), sha256);
    await remote('complete', {
      transferId, phase: 'download', downloadId: agentLink.downloadId, result: 'succeeded',
      receivedBytes: bytes.length, sha256,
    });

    const targetLink = await remote('download', { transferId });
    const acknowledgment = new Promise(resolve => process.once('message', resolve));
    process.send({ url: targetLink.url, etag: targetLink.headers['if-match'], sha256, size: bytes.length });
    const target = await Promise.race([
      acknowledgment,
      new Promise((_, reject) => {
        const timeout = setTimeout(() => reject(Error('Target fixture report timed out')), 90_000);
        timeout.unref();
      }),
    ]);
    assert.ok(target.ok && target.sha256 === sha256 && target.bytes === bytes.length && target.cleaned,
      'Target device did not report a verified and cleaned fixture');
    await remote('complete', {
      transferId, phase: 'download', downloadId: targetLink.downloadId, result: 'succeeded',
      receivedBytes: target.bytes, sha256: target.sha256,
    });
    await remote('delete', { transferId });
    const check = await fetch(targetLink.url, {
      headers: targetLink.headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
    }).catch(() => { throw Error('Object cleanup check failed'); });
    assert.ok([404, 412].includes(check.status));
    await check.body?.cancel();
    assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), sha256);
    evidence = {
      source: 'ASUS isolated Daemon', target: 'Texas VPS', sourceOperationId: uploaded.operationId,
      targetOperationId: target.operationId, receivedBytes: bytes.length, sha256,
      directAgentDownload: true, targetCleaned: true, r2ObjectUnavailable: true,
    };
  } finally {
    await remote('delete', { transferId, force: true });
    await unlink(source);
  }
  if (evidencePath) await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx' });
  console.log('PASS real authorized two-device R2 transfer', JSON.stringify(evidence));
}
