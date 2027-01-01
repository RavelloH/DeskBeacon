import { redactRemoteSecrets, remoteDownloadProgress, type RemoteDownloadCommand, type RemoteDownloadProgress } from '@deskbeacon/protocol';
import { deviceStub, type Env } from './env.js';
import { GiB, PUT_LIMIT, parseRemoteRequest, type RemoteInput, type RemoteRequest } from './remote-transfer-contract.js';
import { R2Client, R2Error, r2Settings } from './remote-transfer-r2.js';
import {
  LATE_WRITE_MS, MAX_DOWNLOADS, RETRY_MS, TOMBSTONE_MS, expireDownloads, nextTransferWork,
  partPlan, partRange, publicDownload, publicTransfer, validatedParts,
  type Download, type Transfer,
} from './remote-transfer-record.js';

const PREFIX = 'transfer:';
const MAX_RECORDS = 512;
const OWNER_BYTES = 32 * GiB;
const GRANT_BYTES = 16 * GiB;
const OWNER_ACTIVE = 32;
const GRANT_ACTIVE = 8;
const DOWNLOAD_TTL_MS = 7_200_000;

class TransferError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function fault(code: string, message: string): never {
  throw new TransferError(code, message);
}

function errorResult(code: string, message: string) {
  return { isError: true, code, message };
}

async function hash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function keyOf(record: Transfer) {
  return PREFIX + record.id;
}

function assertDownload(record: Transfer, id: string) {
  const found = record.downloads.find(download => download.id === id);
  if (!found) fault('REMOTE_DOWNLOAD_NOT_FOUND', 'Download session was not found.');
  return found;
}

export class RemoteTransfers {
  readonly #storage: DurableObjectStorage;
  readonly #r2: R2Client | undefined;
  readonly #urlTtl: number;
  #busy = false;

  constructor(state: DurableObjectState, private readonly env: Env) {
    this.#storage = state.storage;
    const settings = r2Settings(env);
    this.#r2 = settings && new R2Client(settings);
    this.#urlTtl = settings?.urlTtl ?? 0;
  }

  private get r2(): R2Client {
    if (!this.#r2) fault('REMOTE_TRANSFER_NOT_CONFIGURED', 'Remote transfer storage is not configured.');
    return this.#r2;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST') {
      return Response.json(errorResult('INVALID_INPUT', 'Invalid remote transfer request.'), { status: 400 });
    }
    if (path === '/device-lease' || path === '/device-report') return this.deviceEvent(path, request);
    if (path !== '/rpc') return new Response(null, { status: 404 });
    const input = await request.json<{ grant?: unknown; call?: unknown; ownerId?: string; oauthGrantId?: string }>().catch(() => undefined);
    const call = parseRemoteRequest(input?.call);
    if (typeof input?.grant !== 'string' || !input.grant || input.grant.length > 128 || !call) {
      return Response.json(errorResult('INVALID_INPUT', 'Invalid remote transfer arguments.'), { status: 400 });
    }
    if (this.#busy) return Response.json(errorResult('REMOTE_TRANSFER_BUSY', 'Retry after the current request finishes.'));
    this.#busy = true;
    try {
      if (!this.#r2) fault('REMOTE_TRANSFER_NOT_CONFIGURED', 'Remote transfer storage is not configured.');
      return Response.json(await this.execute(input.grant, call, input.ownerId, input.oauthGrantId));
    } catch (error) {
      if (error instanceof TransferError) return Response.json(errorResult(error.code, error.message));
      if (error instanceof R2Error) {
        const code = error.upstreamCode === 'Expired' ? 'REMOTE_TRANSFER_EXPIRED' : 'REMOTE_STORAGE_UNAVAILABLE';
        return Response.json({
          ...errorResult(code, 'Check transfer status before retrying the storage request.'),
          upstreamStatus: error.upstreamStatus,
          upstreamCode: error.upstreamCode,
        });
      }
      return Response.json(errorResult('REMOTE_TRANSFER_INTERNAL', 'Check transfer status before retrying.'));
    } finally {
      this.#busy = false;
    }
  }

  private async execute(grant: string, call: RemoteRequest, ownerId?: string, oauthGrantId?: string) {
    if (call.action === 'create') return this.create(grant, call.args);
    if (call.action === 'list') return this.list(grant, call.args);
    const record = await this.#storage.get<Transfer>(PREFIX + call.args.transferId);
    if (!record || record.grant !== grant) fault('REMOTE_TRANSFER_NOT_FOUND', 'Transfer was not found.');
    if (record.status !== 'deleting' && record.status !== 'deleted') {
      expireDownloads(record, Date.now());
      if (record.expiresAt <= Date.now()) await this.beginDelete(record, 'REMOTE_TRANSFER_EXPIRED');
    }
    switch (call.action) {
      case 'upload_urls': return this.uploadUrls(record, call.args.partNumbers);
      case 'complete': return call.args.phase === 'upload' ? this.finishUpload(record) : this.finishDownload(record, call.args);
      case 'download': return call.args.mode === 'device'
        ? this.startDeviceDownload(record, call.args, ownerId, oauthGrantId) : this.download(record, call.args);
      case 'cancel': {
        const download = assertDownload(record, call.args.downloadId);
        if (!download.device || !ownerId) fault('INVALID_INPUT', 'Cancel requires a device download.');
        return { ...publicTransfer(record), download: download.status === 'issued'
          ? await this.queryDevice(record, download, ownerId, 'cancel') : publicDownload(download) };
      }
      case 'status': {
        const download = call.args.downloadId && assertDownload(record, call.args.downloadId);
        const observeParts = record.uploadMode === 'multipart' && record.uploadId &&
          (record.status === 'awaiting_upload' || record.status === 'finalizing');
        const parts = observeParts ? await this.r2.listParts(record.key, record.uploadId!) : undefined;
        return {
          ...publicTransfer(record),
          ...(download && { download: download.device && download.status === 'issued' && ownerId
            ? await this.queryDevice(record, download, ownerId, 'status') : publicDownload(download) }),
          ...(parts && {
            presentParts: parts.length,
            presentBytes: parts.reduce((sum, part) => sum + part.size, 0),
            presentPartNumbers: parts.map(part => part.number),
          }),
        };
      }
      case 'delete': return this.delete(record, call.args.force, ownerId);
    }
  }

  private entries() {
    return this.#storage.list<Transfer>({ prefix: PREFIX, limit: MAX_RECORDS + 1 });
  }

  private async save(record: Transfer, nextAt = nextTransferWork(record)) {
    record.nextAt = nextAt;
    record.updatedAt = Date.now();
    await this.#storage.transaction(async transaction => {
      await transaction.put(keyOf(record), record);
      const nextAlarm = await transaction.getAlarm();
      if (nextAlarm === null || nextAt < nextAlarm) await transaction.setAlarm(nextAt);
    });
  }

  private async create(grant: string, input: RemoteInput<'create'>) {
    const entries = [...(await this.entries()).values()];
    const idempotency = input.idempotencyKey && await hash(input.idempotencyKey);
    const fingerprint = await hash(JSON.stringify(input));
    if (idempotency) {
      const existing = entries.find(record => record.grant === grant && record.idempotency === idempotency);
      if (existing) {
        if (existing.requestHash !== fingerprint) fault('REMOTE_TRANSFER_CONFLICT', 'Idempotency key belongs to different parameters.');
        return this.createReply(existing);
      }
    }
    const active = entries.filter(record => record.status !== 'deleted');
    const grantActive = active.filter(record => record.grant === grant);
    const reserved = (records: Transfer[]) => records.reduce((total, record) => total + record.expectedBytes, 0);
    if (entries.length >= MAX_RECORDS || active.length >= OWNER_ACTIVE || grantActive.length >= GRANT_ACTIVE ||
        reserved(active) + input.sizeBytes > OWNER_BYTES || reserved(grantActive) + input.sizeBytes > GRANT_BYTES) {
      fault('REMOTE_TRANSFER_QUOTA', 'Storage quota is reserved. Delete unused transfers or wait for cleanup.');
    }
    const uploadMode = input.uploadMode === 'auto' ? (input.sizeBytes > PUT_LIMIT ? 'multipart' : 'put') : input.uploadMode;
    const multipart = uploadMode === 'multipart' ? partPlan(input.sizeBytes) : undefined;
    if ((uploadMode === 'put' && input.sizeBytes > PUT_LIMIT) || (uploadMode === 'multipart' && !multipart)) {
      fault('REMOTE_TRANSFER_LIMIT', 'Choose a valid upload mode for this object size.');
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + input.ttlSeconds * 1000;
    const record: Transfer = {
      id, key: 'deskbeacon/transfer/' + id, grant, ...(idempotency && { idempotency }), requestHash: fingerprint,
      filename: redactRemoteSecrets(input.filename), description: redactRemoteSecrets(input.description),
      contentType: redactRemoteSecrets(input.contentType), expectedBytes: input.sizeBytes,
      ...(input.sha256 && { expectedSha256: input.sha256 }),
      status: 'awaiting_upload', uploadMode, retention: input.retention,
      createdAt: now, updatedAt: now, expiresAt, nextAt: expiresAt, ...multipart, signed: 0, downloads: [],
    };
    // Persist intent and its alarm before making any storage call.
    await this.save(record, multipart ? Math.min(expiresAt, now + RETRY_MS) : expiresAt);
    return this.createReply(record);
  }

  private async createReply(record: Transfer) {
    if (record.status !== 'awaiting_upload' || record.expiresAt <= Date.now()) return publicTransfer(record);
    if (record.uploadMode === 'put') return this.uploadUrls(record);
    await this.ensureMultipart(record);
    return publicTransfer(record);
  }


  private async ensureMultipart(record: Transfer) {
    if (record.uploadId) return record.uploadId;
    // Resolve an earlier ambiguous CreateMultipartUpload before making a new request.
    const [retained, ...duplicates] = await this.r2.listMultipart(record.key);
    for (const upload of duplicates) await this.r2.abortMultipart(record.key, upload);
    record.uploadId = retained ?? await this.r2.createMultipart(record.key, record.contentType);
    await this.save(record, record.status === 'finalizing'
      ? Math.min(record.expiresAt, Date.now() + RETRY_MS)
      : nextTransferWork(record));
    return record.uploadId;
  }

  private expiry(record: Transfer, session?: Download) {
    const limit = Math.min(record.expiresAt, session?.expiresAt ?? Infinity, Date.now() + this.#urlTtl * 1000);
    if (Math.floor(limit / 1000) <= Math.floor(Date.now() / 1000)) {
      fault('REMOTE_TRANSFER_EXPIRED', 'Transfer or download session has expired.');
    }
    return limit;
  }

  private async uploadUrls(record: Transfer, numbers?: number[]) {
    if (record.expiresAt <= Date.now()) fault('REMOTE_TRANSFER_EXPIRED', 'Transfer has expired.');
    if (record.status !== 'awaiting_upload') fault('REMOTE_TRANSFER_CONFLICT', 'Transfer is not awaiting upload.');
    const expiresAt = this.expiry(record);
    if (record.uploadMode === 'put') {
      if (numbers) fault('INVALID_INPUT', 'Single PUT does not accept part numbers.');
      if (record.signed >= 128) fault('REMOTE_TRANSFER_QUOTA', 'Single PUT URL issuance limit reached.');
      record.signed++;
      record.lastPutExpiresAt = Math.max(record.lastPutExpiresAt ?? 0, expiresAt);
      await this.save(record);
      const upload = await this.r2.sign('PUT', record.key, {
        'content-type': record.contentType, 'content-length': String(record.expectedBytes), 'if-none-match': '*',
      }, expiresAt);
      return { ...publicTransfer(record), upload };
    }
    if (!numbers?.length) fault('INVALID_INPUT', 'Multipart upload requires part numbers.');
    const ranges = numbers.map(number => partRange(record, number));
    if (ranges.some(range => !range)) fault('INVALID_INPUT', 'Part number is outside the upload plan.');
    if (record.signed + numbers.length > (record.totalParts ?? 0) * 8 + 128) {
      fault('REMOTE_TRANSFER_QUOTA', 'Multipart URL issuance limit reached.');
    }
    const uploadId = await this.ensureMultipart(record);
    record.signed += numbers.length;
    await this.save(record);
    const parts = await Promise.all(ranges.map(async range => ({
      ...range!,
      ...await this.r2.sign('PUT', record.key, { 'content-length': String(range!.lengthBytes) }, expiresAt, {
        uploadId, partNumber: String(range!.partNumber),
      }),
    })));
    return { ...publicTransfer(record), parts };
  }

  private async finishUpload(record: Transfer) {
    if (record.expiresAt <= Date.now()) fault('REMOTE_TRANSFER_EXPIRED', 'Transfer has expired.');
    if (record.status === 'ready') return publicTransfer(record);
    if (record.status !== 'awaiting_upload' && record.status !== 'finalizing') {
      fault('REMOTE_TRANSFER_CONFLICT', 'Transfer can no longer be completed.');
    }
    record.status = 'finalizing';
    await this.save(record, Math.min(record.expiresAt, Date.now() + RETRY_MS));
    let object = await this.r2.head(record.key);
    if (!object && record.uploadMode === 'multipart') {
      const uploadId = await this.ensureMultipart(record);
      // ensureMultipart can save the new upload ID. Keep the finalizing retry scheduled.
      await this.save(record, Math.min(record.expiresAt, Date.now() + RETRY_MS));
      const parts = validatedParts(record, await this.r2.listParts(record.key, uploadId));
      if (!parts) {
        record.status = 'awaiting_upload';
        await this.save(record);
        fault('REMOTE_UPLOAD_INCOMPLETE', 'A part is missing or does not match the planned length.');
      }
      await this.r2.completeMultipart(record.key, uploadId, parts);
      object = await this.r2.head(record.key);
      if (!object) fault('REMOTE_STORAGE_UNAVAILABLE', 'Completed object is not visible yet.');
    }
    if (!object) {
      record.status = 'awaiting_upload';
      await this.save(record);
      fault('REMOTE_UPLOAD_INCOMPLETE', 'No uploaded object is visible.');
    }
    if (object.size !== record.expectedBytes) {
      await this.beginDelete(record, 'REMOTE_SIZE_MISMATCH');
      fault('REMOTE_SIZE_MISMATCH', 'Object length does not match the reservation. Create a new transfer.');
    }
    record.actualBytes = object.size;
    record.etag = object.etag;
    record.status = 'ready';
    await this.save(record);
    return publicTransfer(record);
  }

  private async download(record: Transfer, input: Extract<RemoteInput<'download'>, { mode: 'url' }>) {
    if (record.expiresAt <= Date.now()) fault('REMOTE_TRANSFER_EXPIRED', 'Transfer has expired.');
    if (record.uploadMode === 'put' && record.status === 'awaiting_upload') await this.finishUpload(record);
    if (record.status !== 'ready' || !record.etag) fault('REMOTE_TRANSFER_CONFLICT', 'Transfer is not ready.');
    const idempotency = input.idempotencyKey && await hash(input.idempotencyKey);
    let download = input.downloadId ? assertDownload(record, input.downloadId) :
      idempotency ? record.downloads.find(attempt => attempt.idempotency === idempotency) : undefined;
    if (download && (download.status !== 'issued' || download.device)) {
      fault('REMOTE_TRANSFER_CONFLICT', 'Download session has ended. Start a new download session.');
    }
    if (!download) {
      if (record.downloads.length >= MAX_DOWNLOADS) fault('REMOTE_TRANSFER_QUOTA', 'Download session quota reached.');
      if (record.retention === 'after_download' && record.downloads.some(attempt => attempt.status === 'issued')) {
        fault('REMOTE_TRANSFER_CONFLICT', 'An active download already owns this transfer.');
      }
      const now = Date.now();
      download = {
        id: crypto.randomUUID(), status: 'issued', createdAt: now,
        expiresAt: Math.min(record.expiresAt, now + DOWNLOAD_TTL_MS), ...(idempotency && { idempotency }),
      };
      record.downloads.push(download);
    }
    if (record.signed >= (record.totalParts ?? 0) * 8 + 512) {
      fault('REMOTE_TRANSFER_QUOTA', 'Transfer URL issuance limit reached.');
    }
    const expiresAt = this.expiry(record, download);
    record.signed++;
    await this.save(record);
    const link = await this.r2.sign('GET', record.key, { 'if-match': record.etag }, expiresAt);
    return {
      ...publicTransfer(record), downloadId: download.id, download: publicDownload(download),
      ...link, supportsRange: true, verification: 'report-only',
    };
  }

  private async finishDownload(record: Transfer, input: Extract<RemoteInput<'complete'>, { phase: 'download' }>,
    progress?: RemoteDownloadProgress) {
    const download = assertDownload(record, input.downloadId);
    if (Boolean(download.device) !== Boolean(progress))
      fault('REMOTE_TRANSFER_CONFLICT', 'Only the device can confirm a device download.');
    const target = input.result === 'succeeded' ? 'completed' : input.result;
    if (download.status !== 'issued') {
      if (download.status === target && download.receivedBytes === input.receivedBytes && download.sha256 === input.sha256) {
        return { ...publicTransfer(record), download: publicDownload(download) };
      }
      fault('REMOTE_TRANSFER_CONFLICT', 'Download session has ended.');
    }
    if (record.status !== 'ready') fault('REMOTE_TRANSFER_CONFLICT', 'Transfer is not ready.');
    if (target === 'completed' && (input.receivedBytes !== record.expectedBytes ||
        (record.expectedSha256 !== undefined && input.sha256 !== record.expectedSha256))) {
      fault('REMOTE_DOWNLOAD_MISMATCH', 'Reported size or SHA-256 does not match the transfer.');
    }
    download.status = target;
    if (progress) download.terminal = progress;
    if (input.receivedBytes !== undefined) download.receivedBytes = input.receivedBytes;
    if (input.sha256 !== undefined) download.sha256 = input.sha256;
    if (target === 'completed' && record.retention === 'after_download') {
      // Record the confirmation and deletion intent together before remote deletion.
      await this.beginDelete(record);
      await this.tryCleanup(record);
    } else {
      await this.save(record);
    }
    return { ...publicTransfer(record), download: publicDownload(download) };
  }

  private async deviceCommand(ownerId: string, deviceId: string, command: RemoteDownloadCommand, oauthGrantId?: string) {
    try {
      const response = await deviceStub(this.env, deviceId).fetch('https://device.internal/remote-download', {
        method: 'POST', body: JSON.stringify({ ownerId, command, oauthGrantId }),
      });
      return await response.json<{ errorCode?: string; progress?: RemoteDownloadProgress }>();
    } catch {
      return { errorCode: 'REMOTE_DOWNLOAD_ACK_UNKNOWN' };
    }
  }

  private async queryDevice(record: Transfer, download: Download, ownerId: string, action: 'status' | 'cancel') {
    const result = await this.deviceCommand(ownerId, download.device!.id, {
      action, downloadId: download.id, grantId: record.grant,
    }, download.device!.oauthGrantId);
    if (result.progress && result.progress.totalBytes === record.expectedBytes) {
      await this.acceptDeviceProgress(record, download, result.progress);
      return { ...publicDownload(download), progress: result.progress, progressSource: 'device',
        status: download.status === 'issued' ? result.progress.status : download.status };
    }
    return { ...publicDownload(download), errorCode: result.errorCode ?? 'REMOTE_DOWNLOAD_ACK_UNKNOWN' };
  }

  private async startDeviceDownload(record: Transfer, input: Extract<RemoteInput<'download'>, { mode: 'device' }>,
    ownerId?: string, oauthGrantId?: string) {
    if (!ownerId || !oauthGrantId) fault('FORBIDDEN', 'Agent grant is no longer available.');
    const idempotency = input.idempotencyKey && await hash(input.idempotencyKey);
    const fingerprint = await hash(JSON.stringify([input.deviceId, input.targetPath, input.overwrite]));
    let download = idempotency && record.downloads.find(attempt => attempt.idempotency === idempotency) || undefined;
    if (download && download.device?.fingerprint !== fingerprint)
      fault('REMOTE_TRANSFER_CONFLICT', 'Idempotency key belongs to different download parameters.');
    if (download && download.status !== 'issued') return { ...publicTransfer(record), downloadId: download.id, download: publicDownload(download) };
    if (record.uploadMode === 'put' && record.status === 'awaiting_upload') await this.finishUpload(record);
    if (record.status !== 'ready' || !record.etag || record.expiresAt <= Date.now())
      fault('REMOTE_TRANSFER_CONFLICT', 'Transfer is not ready.');
    const newSession = !download;
    if (!download) {
      if (record.downloads.length >= MAX_DOWNLOADS) fault('REMOTE_TRANSFER_QUOTA', 'Download session quota reached.');
      if (record.retention === 'after_download' && record.downloads.some(attempt => attempt.status === 'issued'))
        fault('REMOTE_TRANSFER_CONFLICT', 'An active download already owns this transfer.');
      const now = Date.now();
      download = {
        id: crypto.randomUUID(), status: 'issued', createdAt: now, expiresAt: Math.min(record.expiresAt, now + DOWNLOAD_TTL_MS),
        ...(idempotency && { idempotency }), device: { id: input.deviceId, fingerprint, oauthGrantId },
      };
      record.downloads.push(download);
      await this.save(record);
    }
    const result = await this.deviceCommand(ownerId, input.deviceId, { action: 'start', job: {
      deviceId: input.deviceId, targetPath: input.targetPath, overwrite: input.overwrite,
      downloadId: download.id, transferId: record.id, grantId: record.grant, etag: record.etag,
      sizeBytes: record.expectedBytes, expectedSha256: record.expectedSha256, expiresAt: download.expiresAt,
    } }, oauthGrantId);
    if (result.errorCode) {
      // If delivery is ambiguous, preserve the ID and let status or an idempotent retry resolve it.
      if (result.errorCode !== 'REMOTE_DOWNLOAD_ACK_UNKNOWN' && newSession) {
        record.downloads = record.downloads.filter(attempt => attempt.id !== download!.id);
        await this.save(record);
      }
      return { ...errorResult(result.errorCode, 'Device download admission did not complete. Check status before retrying.'),
        ...(record.downloads.includes(download) && { downloadId: download.id }) };
    }
    if (result.progress) await this.acceptDeviceProgress(record, download, result.progress);
    return { ...publicTransfer(record), downloadId: download.id, download: { ...publicDownload(download),
      status: result.progress?.status ?? 'issued', progress: result.progress, progressSource: 'device' } };
  }

  private async acceptDeviceProgress(record: Transfer, download: Download, progress: RemoteDownloadProgress) {
    if (download.status !== 'issued' || !['completed', 'failed', 'cancelled'].includes(progress.status)) return;
    await this.finishDownload(record, {
      phase: 'download', transferId: record.id, downloadId: download.id,
      result: progress.status === 'completed' ? 'succeeded' : progress.status === 'failed' ? 'failed' : 'cancelled',
      receivedBytes: progress.receivedBytes, sha256: progress.sha256,
    }, progress);
  }

  private async deviceEvent(path: string, request: Request) {
    const body = await request.json<{ grantId?: string; deviceId?: string; transferId?: string;
      downloadId?: string; progress?: unknown }>().catch(() => undefined);
    const report = path === '/device-report';
    const progress = report ? remoteDownloadProgress.safeParse(body?.progress) : undefined;
    const downloadId = progress?.success ? progress.data.downloadId : body?.downloadId;
    if (!this.#r2 || !body?.grantId || !body.deviceId || !body.transferId || !downloadId || (report && !progress?.success))
      return Response.json({ errorCode: 'INVALID_INPUT' }, { status: 400 });
    if (this.#busy) return Response.json({ errorCode: 'REMOTE_TRANSFER_BUSY' }, { status: 503 });
    this.#busy = true;
    try {
      const record = await this.#storage.get<Transfer>(PREFIX + body.transferId);
      const download = record?.downloads.find(attempt => attempt.id === downloadId);
      if (!record || record.grant !== body.grantId || !download || download.device?.id !== body.deviceId)
        return Response.json({ errorCode: 'REMOTE_DOWNLOAD_NOT_FOUND' }, { status: 404 });
      if (progress?.success) {
        if (!['completed', 'failed', 'cancelled'].includes(progress.data.status) ||
            progress.data.totalBytes !== record.expectedBytes || progress.data.receivedBytes > record.expectedBytes ||
            (progress.data.status === 'completed' && !progress.data.sha256))
          return Response.json({ errorCode: 'INVALID_INPUT' }, { status: 400 });
        if (download.expiresAt > Date.now() && record.status === 'ready')
          await this.acceptDeviceProgress(record, download, progress.data);
        return Response.json({ acknowledged: true });
      }
      if (download.status !== 'issued' || download.expiresAt <= Date.now() || record.status !== 'ready' || !record.etag)
        return Response.json({ errorCode: 'REMOTE_DOWNLOAD_ENDED' }, { status: 409 });
      if (record.signed >= (record.totalParts ?? 0) * 8 + 512)
        return Response.json({ errorCode: 'REMOTE_TRANSFER_QUOTA' }, { status: 409 });
      const expiry = this.expiry(record, download);
      const link = await this.r2.sign('GET', record.key, { 'if-match': record.etag }, expiry);
      record.signed++;
      await this.save(record);
      return Response.json({ lease: { url: link.url, expiresAt: Date.parse(link.expiresAt) } });
    } catch (error) {
      if (error instanceof TransferError) return Response.json({ errorCode: error.code }, { status: 409 });
      return Response.json({ errorCode: 'REMOTE_STORAGE_UNAVAILABLE' }, { status: 503 });
    } finally {
      this.#busy = false;
    }
  }

  private async list(grant: string, input: RemoteInput<'list'>) {
    const key = (record: Transfer) => String(record.createdAt) + ':' + record.id;
    const records = [...(await this.entries()).values()].filter(record => (
      record.grant === grant &&
      (input.includeDeleted || record.status !== 'deleted') &&
      (!input.status || record.status === input.status) &&
      (!input.filename || record.filename.toLowerCase().includes(input.filename.toLowerCase())) &&
      (!input.createdAfter || record.createdAt >= Date.parse(input.createdAfter)) &&
      (!input.createdBefore || record.createdAt <= Date.parse(input.createdBefore)) &&
      (!input.cursor || key(record) < input.cursor)
    )).sort((a, b) => key(b).localeCompare(key(a)));
    const page = records.slice(0, input.limit);
    return {
      transfers: page.map(publicTransfer),
      ...(records.length > page.length && { nextCursor: key(page.at(-1)!) }),
    };
  }

  private async delete(record: Transfer, force: boolean, ownerId?: string) {
    if (record.status === 'deleted' || record.status === 'deleting') return publicTransfer(record);
    const active = record.status === 'awaiting_upload' || record.status === 'finalizing' ||
      record.downloads.some(download => download.status === 'issued');
    if (active && !force) fault('REMOTE_TRANSFER_CONFLICT', 'Transfer is active. Set force to cancel and delete it.');
    const devices = record.downloads.filter(download => download.device && download.status === 'issued');
    await this.beginDelete(record);
    if (ownerId && devices.length) await Promise.all(devices.map(download => this.deviceCommand(ownerId, download.device!.id,
      { action: 'cancel', downloadId: download.id, grantId: record.grant }, download.device!.oauthGrantId)));
    await this.tryCleanup(record);
    return publicTransfer(record);
  }

  private async beginDelete(record: Transfer, reason?: string) {
    record.status = 'deleting';
    if (reason) record.failure = reason;
    for (const download of record.downloads) {
      if (download.status === 'issued') download.status = 'cancelled';
    }
    await this.save(record, Date.now());
  }

  private async tryCleanup(record: Transfer) {
    try {
      if (record.uploadMode === 'multipart') {
        // Include ambiguous CreateMultipartUpload attempts, even if their IDs were never persisted.
        const uploads = new Set(await this.r2.listMultipart(record.key));
        if (record.uploadId) uploads.add(record.uploadId);
        for (const id of uploads) await this.r2.abortMultipart(record.key, id);
      }
      await this.r2.delete(record.key);
      const lateWriteDeadline = record.lastPutExpiresAt === undefined ? 0 : record.lastPutExpiresAt + LATE_WRITE_MS;
      if (lateWriteDeadline > Date.now()) {
        record.cleanupAt = lateWriteDeadline;
        await this.save(record, lateWriteDeadline);
        return;
      }
      record.status = 'deleted';
      delete record.uploadId;
      delete record.cleanupAt;
      await this.save(record, Date.now() + TOMBSTONE_MS);
    } catch {
      await this.save(record, Date.now() + RETRY_MS);
    }
  }

  private async reconcile(record: Transfer) {
    if (record.status === 'deleted') {
      await this.#storage.delete(keyOf(record));
      return;
    }
    if (record.status !== 'deleting' && record.expiresAt <= Date.now()) {
      expireDownloads(record, Date.now());
      await this.beginDelete(record, 'REMOTE_TRANSFER_EXPIRED');
    }
    if (record.status === 'deleting') {
      await this.tryCleanup(record);
      return;
    }
    expireDownloads(record, Date.now());
    if (record.status === 'finalizing') {
      await this.finishUpload(record);
      return;
    }
    if (record.status === 'awaiting_upload' && record.uploadMode === 'multipart' && !record.uploadId) {
      await this.ensureMultipart(record);
      return;
    }
    await this.save(record);
  }

  async alarm() {
    if (this.#busy) {
      await this.#storage.setAlarm(Date.now() + 1000);
      return;
    }
    this.#busy = true;
    try {
      const now = Date.now();
      const records = [...(await this.entries()).values()];
      const due = records.filter(record => record.nextAt <= now).sort((a, b) => a.nextAt - b.nextAt);
      for (const record of due.slice(0, 8)) {
        try {
          await this.reconcile(record);
        } catch {
          if (record.nextAt <= Date.now()) await this.save(record, Date.now() + RETRY_MS);
        }
      }
      const pending = [...(await this.entries()).values()];
      const next = Math.min(...pending.map(record => record.nextAt));
      if (Number.isFinite(next)) await this.#storage.setAlarm(Math.max(Date.now() + 500, next));
      else await this.#storage.deleteAlarm();
    } finally {
      this.#busy = false;
    }
  }
}
