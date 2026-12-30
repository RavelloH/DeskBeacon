import assert from 'node:assert/strict';
import { AwsClient } from 'aws4fetch';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { localSecret, solveCap } from './cap-e2e-helper.mjs';

export async function runR2RecoveryE2e({ base, request, secondAgent, secondClientId, evidencePath }) {
  const settings = Object.fromEntries(
    readFileSync(new URL('../../../.dev.vars', import.meta.url), 'utf8').split(/\r?\n/)
      .filter(line => line.startsWith('R2_REMOTE_')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  assert.equal(settings.R2_REMOTE_BUCKET, 'deskbeacon-m2-e2e-20261230');
  const aws = new AwsClient({
    accessKeyId: settings.R2_REMOTE_ACCESS_KEY_ID, secretAccessKey: settings.R2_REMOTE_SECRET_ACCESS_KEY,
    service: 's3', region: 'auto', retries: 0,
  });
  let id = 4000;
  const remote = async (call, action, args) => {
    const response = await call('tools/call', { name: 'remote_transfer', arguments: { action, args } }, ++id);
    assert.equal(response.status, 200);
    const data = response.raw.split(/\r?\n/).find(line => line.startsWith('data: '));
    const result = JSON.parse(data ? data.slice(6) : response.raw).result?.structuredContent;
    assert.ok(result && !result.isError, action + ': ' + result?.code);
    return result;
  };
  const content = randomBytes(64);
  let recovered;
  const transfer = await remote(request, 'create', {
    filename: 'recover-' + randomUUID() + '.bin', description: 'Recover a committed test multipart object',
    sizeBytes: content.length, uploadMode: 'multipart', ttlSeconds: 300,
  });
  const transferId = transfer.transferId;
  try {
    const { parts: [part] } = await remote(request, 'upload_urls', { transferId, partNumbers: [1] });
    const uploaded = await fetch(part.url, { method: 'PUT', headers: part.headers, body: content, signal: AbortSignal.timeout(20_000) });
    assert.equal(uploaded.status, 200);
    const etag = uploaded.headers.get('ETag');
    assert.match(etag ?? '', /^"[a-f0-9]+"$/);
    const target = new URL(part.url);
    const uploadId = target.searchParams.get('uploadId');
    assert.ok(uploadId);
    target.search = new URLSearchParams({ uploadId }).toString();
    // Commit at the provider before the DO persists its transition, matching
    // the externally visible state after a crash between those two operations.
    const committed = await aws.fetch(target, {
      method: 'POST', headers: { 'content-type': 'application/xml', 'if-none-match': '*' },
      body: '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>' + etag + '</ETag></Part></CompleteMultipartUpload>',
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(committed.status, 200);
    assert.match(await committed.text(), /<CompleteMultipartUploadResult/);
    recovered = await remote(request, 'complete', { transferId, phase: 'upload' });
    assert.equal(recovered.status, 'ready');
    assert.equal(recovered.actualBytes, content.length);
    assert.equal((await remote(request, 'complete', { transferId, phase: 'upload' })).etag, recovered.etag);
  } finally {
    const cleanup = await remote(request, 'delete', { transferId, force: true });
    assert.equal(cleanup.status, 'deleted');
  }

  const revoked = await remote(secondAgent, 'create', {
    filename: 'revocation.bin', description: 'Check test OAuth grant revocation',
    sizeBytes: content.length, ttlSeconds: 60,
  });
  const endpoint = new URL(revoked.upload.url);
  endpoint.search = '';
  try {
    const response = await fetch(base + '/manage/token', {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ secret: localSecret(), capToken: await solveCap(base) }),
    });
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const headers = { origin: base, authorization: 'Bearer ' + token };
    let cursor = undefined;
    let grant;
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ role: 'agent', ...(cursor && { cursor }) });
      const listing = await fetch(base + '/manage/api/grants?' + query, { headers });
      assert.equal(listing.status, 200);
      const data = await listing.json();
      grant = data.items.find(record => record.clientId === secondClientId);
      cursor = data.cursor;
      if (grant || !cursor) break;
    }
    assert.ok(grant, 'The specific fixture grant must be identified by its test client');
    const deletion = await fetch(base + '/manage/api/grants/' + encodeURIComponent(grant.id), { method: 'DELETE', headers });
    assert.equal(deletion.status, 200);
    const denied = await secondAgent('tools/call', {
      name: 'remote_transfer', arguments: { action: 'upload_urls', args: { transferId: revoked.transferId } },
    }, ++id);
    assert.ok([401, 403].includes(denied.status), 'A revoked Agent must be unable to renew signed URLs');
  } finally {
    const clean = await aws.fetch(endpoint, { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
    assert.ok([204, 404].includes(clean.status));
  }
  const report = { recoveredBytes: recovered.actualBytes, r2CommittedBeforeDoConfirmation: true, repeatedCompleteStable: true,
    revokedFixtureGrantCannotRenew: true };
  const reservation = await remote(request, 'create', {
    filename: 'reservation.bin', description: 'Verify the grant reservation limit without uploading bytes',
    sizeBytes: 16 * 1024 ** 3, uploadMode: 'multipart', ttlSeconds: 60,
  });
  try {
    const over = await request('tools/call', {
      name: 'remote_transfer', arguments: { action: 'create', args: {
        filename: 'over-limit.bin', description: 'Verify quota rejection', sizeBytes: 1,
      } },
    }, ++id);
    assert.equal(over.status, 200);
    assert.match(over.raw, /REMOTE_TRANSFER_QUOTA/);
    report.quotaReservationVerified = true;
  } finally {
    const removed = await remote(request, 'delete', { transferId: reservation.transferId, force: true });
    assert.equal(removed.status, 'deleted');
  }
  if (evidencePath) writeFileSync(evidencePath, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log('PASS real provider completion recovery and actual OAuth grant revocation');
}
