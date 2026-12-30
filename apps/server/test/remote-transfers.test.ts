import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import { parseRemoteRequest, GiB } from '../src/remote-transfer-contract.js';
import { LATE_WRITE_MS, partPlan } from '../src/remote-transfer-record.js';
import { R2Client, R2Error, listedEtag, type R2Object } from '../src/remote-transfer-r2.js';
import { RemoteTransfers } from '../src/remote-transfers.js';

function fixture() {
  const records = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    list: async () => structuredClone(records),
    get: async (key: string) => structuredClone(records.get(key)),
    put: async (key: string, value: unknown) => { records.set(key, structuredClone(value)); },
    delete: async (key: string) => records.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => { alarm = time; },
    deleteAlarm: async () => { alarm = null; },
    transaction: async (callback: (store: unknown) => unknown): Promise<unknown> => callback(storage),
  };
  const settings = {
    R2_REMOTE_ACCOUNT_ID: 'a'.repeat(32), R2_REMOTE_BUCKET: 'test-only',
    R2_REMOTE_ACCESS_KEY_ID: 'fixture-key', R2_REMOTE_SECRET_ACCESS_KEY: 'fixture-secret',
    R2_REMOTE_LINK_TTL: '10',
  } as Env;
  const recreate = () => new RemoteTransfers({ storage } as unknown as DurableObjectState, settings);
  let instance = recreate();
  const objects = new Map<string, R2Object>();
  const uploads = new Map<string, string>();
  let currentKey: string | undefined;
  vi.spyOn(R2Client.prototype, 'sign').mockImplementation(async (method, key, headers, expiresAt) => {
    currentKey = key;
    return { method, url: 'https://fixture.invalid/?X-Amz-Signature=private', headers, expiresAt: new Date(expiresAt).toISOString() };
  });
  vi.spyOn(R2Client.prototype, 'head').mockImplementation(async key => objects.get(key));
  vi.spyOn(R2Client.prototype, 'delete').mockImplementation(async key => { objects.delete(key); });
  vi.spyOn(R2Client.prototype, 'listMultipart').mockImplementation(async key => uploads.has(key) ? [uploads.get(key)!] : []);
  vi.spyOn(R2Client.prototype, 'abortMultipart').mockImplementation(async key => { uploads.delete(key); });
  const call = async (action: string, args: Record<string, unknown> = {}, grant = 'grant-1') => {
    const request = new Request('https://internal/rpc', {
      method: 'POST', body: JSON.stringify({ grant, call: { action, args } }),
    });
    return (await instance.fetch(request)).json<any>();
  };
  return {
    call, records, uploads, objects,
    alarm: () => instance.alarm(),
    restart: () => { instance = recreate(); },
    nextAlarm: () => alarm,
    key: () => currentKey!,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const data = { filename: '测试.bin', description: 'Use a synthetic file', sizeBytes: 20 };
const etag = '"447e56d809bc9f5b5637dc848c659a59"';

describe('remote transfer control plane', () => {
  it('accepts the ETag forms returned by R2 without decoding arbitrary XML entities', () => {
    expect(listedEtag('&quot;447e56d809bc9f5b5637dc848c659a59&quot;')).toBe(etag);
    expect(listedEtag('&#34;447e56d809bc9f5b5637dc848c659a59&#34;')).toBe(etag);
    expect(listedEtag('&external;')).toBeUndefined();
    expect(listedEtag('W/' + etag)).toBeUndefined();
  });
  it('rejects paths, oversized part batches, mixed session IDs and unsafe routing', () => {
    expect(parseRemoteRequest({ action: 'create', args: { ...data, filename: 'C:\\file' } })).toBeUndefined();
    expect(parseRemoteRequest({ action: 'list', deviceId: 'elsewhere' })).toBeUndefined();
    expect(parseRemoteRequest({ action: 'constructor' })).toBeUndefined();
    expect(partPlan(4 * GiB + 1)?.totalParts).toBeGreaterThan(1);
    expect(partPlan(0)).toBeUndefined();
  });

  it('reserves once, hides other grants, and retains quota until the late PUT sweep', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T00:00:00Z'));
    const test = fixture();
    const made = await test.call('create', { ...data, idempotencyKey: 'same' });
    const args = { transferId: made.transferId };
    const duplicate = await test.call('create', { ...data, idempotencyKey: 'same' });
    expect(duplicate.transferId).toBe(made.transferId);
    expect(test.records.size).toBe(1);
    expect(JSON.stringify([...test.records.values()])).not.toContain('private');
    expect(await test.call('create', { ...data, sizeBytes: 5, idempotencyKey: 'same' })).toMatchObject({
      code: 'REMOTE_TRANSFER_CONFLICT',
    });
    expect(await test.call('status', args, 'grant-2')).toMatchObject({ code: 'REMOTE_TRANSFER_NOT_FOUND' });
    expect(await test.call('list', {}, 'grant-2')).toEqual({ transfers: [] });
    expect(await test.call('delete', args)).toMatchObject({ code: 'REMOTE_TRANSFER_CONFLICT' });
    expect(await test.call('delete', { ...args, force: true })).toMatchObject({ status: 'deleting' });
    test.objects.set(test.key(), { size: 20, etag });
    expect(await test.call('complete', { ...args, phase: 'upload' })).toMatchObject({ code: 'REMOTE_TRANSFER_CONFLICT' });
    test.restart();
    vi.setSystemTime(Date.now() + LATE_WRITE_MS + 11_000);
    await test.alarm();
    expect(test.objects.size).toBe(0);
    expect(await test.call('status', args)).toMatchObject({ status: 'deleted' });
    expect(test.nextAlarm()).toBeGreaterThan(Date.now());
  });

  it('reconciles ambiguous multipart initiation and completion across restarts', async () => {
    const test = fixture();
    vi.spyOn(R2Client.prototype, 'createMultipart').mockImplementationOnce(async key => {
      test.uploads.set(key, 'upload-1');
      throw new R2Error(503, 'RequestUnavailable');
    });
    const input = { ...data, uploadMode: 'multipart', idempotencyKey: 'once' };
    expect(await test.call('create', input)).toMatchObject({ code: 'REMOTE_STORAGE_UNAVAILABLE' });
    test.restart();
    const created = await test.call('create', input);
    expect(created).toMatchObject({ uploadMode: 'multipart', totalParts: 1 });
    const args = { transferId: created.transferId, phase: 'upload' };
    vi.spyOn(R2Client.prototype, 'listParts').mockResolvedValueOnce([{ number: 1, size: 17, etag }]);
    expect(await test.call('complete', args)).toMatchObject({ code: 'REMOTE_UPLOAD_INCOMPLETE' });
    vi.spyOn(R2Client.prototype, 'listParts').mockResolvedValueOnce([{ number: 1, size: 20, etag }]);
    vi.spyOn(R2Client.prototype, 'completeMultipart').mockImplementationOnce(async key => {
      test.objects.set(key, { size: 20, etag });
      test.uploads.delete(key);
      throw new R2Error(503, 'RequestUnavailable');
    });
    expect(await test.call('complete', args)).toMatchObject({ code: 'REMOTE_STORAGE_UNAVAILABLE' });
    test.restart();
    expect(await test.call('complete', args)).toMatchObject({ status: 'ready', actualBytes: 20 });
    expect(R2Client.prototype.createMultipart).toHaveBeenCalledTimes(1);
    expect(R2Client.prototype.completeMultipart).toHaveBeenCalledTimes(1);
  });

  it('tracks one after-download lease, accepts validated explicit reports, and never revives a deleted record', async () => {
    const test = fixture();
    const sha = 'ab'.repeat(32);
    const made = await test.call('create', { ...data, sha256: sha });
    test.objects.set(test.key(), { size: 20, etag });
    const args = { transferId: made.transferId };
    const first = await test.call('download', args);
    expect(first).toMatchObject({ status: 'ready', verification: 'report-only' });
    expect(await test.call('download', { ...args, downloadId: first.downloadId })).toMatchObject({ downloadId: first.downloadId });
    expect(await test.call('download', args)).toMatchObject({ code: 'REMOTE_TRANSFER_CONFLICT' });
    const confirm = { ...args, phase: 'download', downloadId: first.downloadId, result: 'succeeded', receivedBytes: 20 };
    expect(await test.call('complete', { ...confirm, sha256: 'cd'.repeat(32) })).toMatchObject({ code: 'REMOTE_DOWNLOAD_MISMATCH' });
    expect(await test.call('complete', { ...confirm, sha256: sha })).toMatchObject({
      status: 'deleting', download: { status: 'completed', reportedSha256: sha },
    });
    expect(await test.call('complete', { ...confirm, sha256: sha })).toMatchObject({ download: { status: 'completed' } });
    expect(await test.call('download', args)).toMatchObject({ code: 'REMOTE_TRANSFER_CONFLICT' });
  });
});
