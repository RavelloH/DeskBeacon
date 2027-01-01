import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { RemoteDownloadCommand, RemoteDownloadJob, RemoteDownloadLease, RemoteDownloadProgress } from '@deskbeacon/protocol';
import {
  alreadyPublished, checkSpace, createStage, digestStage, DownloadError, localTarget,
  openStage, publishStage, readDownloadRange, removeStage, type StagingFile,
} from './remote-download-file.js';

const RANGE_BYTES = 8 * 1024 ** 2;
const PARALLEL_RANGES = 3;
const ACTIVE_JOBS = 2;
const MAX_QUEUED_JOBS = 8;
const SPEED_WINDOW = 5_000;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const WAIT = new Set(['DEVICE_DISCONNECTED', 'REMOTE_TRANSFER_BUSY', 'REMOTE_STORAGE_UNAVAILABLE', 'REMOTE_DOWNLOAD_LEASE_TIMEOUT']);

type Row = {
  job: RemoteDownloadJob;
  createdAt: number;
  status: RemoteDownloadProgress['status'];
  stage?: StagingFile;
  finished: Record<number, string>;
  sha256?: string;
  errorCode?: string;
};
type Running = {
  controller: AbortController;
  finished: Promise<void>;
  bytes: number;
  meter: Map<number, number>;
  committing: boolean;
};

export class RemoteDownloads {
  private readonly running = new Map<string, Running>();
  private readonly rows = new Map<string, Row>();
  private readonly pending = new Set<string>();
  private ready = false;
  private closing = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: DatabaseSync, private readonly deviceId: string,
    private readonly fetchLease: (job: RemoteDownloadJob) => Promise<RemoteDownloadLease>,
    private readonly report: (job: RemoteDownloadJob, progress: RemoteDownloadProgress) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS remote_downloads (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL)`);
    for (const entry of db.prepare('SELECT id, body, acknowledged FROM remote_downloads WHERE device_id=?').all(deviceId)) {
      const row = JSON.parse(String(entry.body)) as Row;
      if (!TERMINAL.has(row.status) || row.stage || row.job.expiresAt + 86_400_000 > Date.now()) {
        this.rows.set(row.job.downloadId, row);
        if (TERMINAL.has(row.status) && !entry.acknowledged && row.job.expiresAt > Date.now()) this.pending.add(row.job.downloadId);
      } else {
        db.prepare('DELETE FROM remote_downloads WHERE id=?').run(String(entry.id));
      }
    }
  }

  private save(row: Row) {
    if (this.closing) return;
    this.db.prepare(`INSERT INTO remote_downloads(id,device_id,expires_at,body) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body`)
      .run(row.job.downloadId, this.deviceId, row.job.expiresAt, JSON.stringify(row));
  }

  setConnected(ready: boolean) {
    this.ready = ready;
    if (!ready) {
      for (const active of this.running.values()) {
        if (!active.committing) active.controller.abort(new DownloadError('DEVICE_DISCONNECTED', true));
      }
    }
    this.kick();
  }

  command(command: RemoteDownloadCommand) {
    const id = command.action === 'start' ? command.job.downloadId : command.downloadId;
    let row = this.rows.get(id);
    if (command.action === 'start') {
      const job = { ...command.job, targetPath: localTarget(command.job.targetPath) };
      if (job.deviceId !== this.deviceId || job.expiresAt <= Date.now()) throw new DownloadError('FORBIDDEN');
      if (row && JSON.stringify(row.job) !== JSON.stringify(job)) throw new DownloadError('REMOTE_TRANSFER_CONFLICT');
      if (!row) {
        const active = [...this.rows.values()].filter(item => !TERMINAL.has(item.status));
        if (active.length >= MAX_QUEUED_JOBS) throw new DownloadError('REMOTE_DOWNLOAD_BUSY');
        const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
        if (active.some(item => pathKey(item.job.targetPath) === pathKey(job.targetPath)))
          throw new DownloadError('DOWNLOAD_TARGET_BUSY');
        row = { job, createdAt: Date.now(), status: 'queued', finished: {} };
        this.save(row);
        this.rows.set(id, row);
        queueMicrotask(() => this.kick());
      }
    } else {
      if (!row || row.job.grantId !== command.grantId) throw new DownloadError('REMOTE_DOWNLOAD_NOT_FOUND');
      if (command.action === 'cancel') this.cancel(id);
    }
    return { progress: this.progress(row) };
  }

  cancel(id: string) {
    const row = this.rows.get(id);
    if (!row || TERMINAL.has(row.status)) return false;
    const active = this.running.get(id);
    if (active?.committing || row.status === 'committing') return false;
    if (active) active.controller.abort(new DownloadError('DOWNLOAD_CANCELLED'));
    this.finish(row, 'cancelled');
    if (!active) void this.cleanup(row);
    this.kick();
    return true;
  }

  revoke(grant: string) {
    for (const row of this.rows.values()) if (row.job.grantId === grant) this.cancel(row.job.downloadId);
  }

  acknowledge(id: string) {
    if (this.closing) return;
    this.pending.delete(id);
    this.db.prepare('UPDATE remote_downloads SET acknowledged=1 WHERE id=? AND device_id=?').run(id, this.deviceId);
  }

  stop() {
    this.closing = true;
    clearTimeout(this.timer);
    for (const active of this.running.values()) {
      if (!active.committing) active.controller.abort(new DownloadError('DEVICE_DISCONNECTED', true));
    }
    return Promise.allSettled([...this.running.values()].map(active => active.finished));
  }

  tasks() {
    return [...this.rows.values()].filter(row => !TERMINAL.has(row.status)).map(row => {
      const progress = this.progress(row);
      return { id: row.job.downloadId, path: row.job.targetPath, start: row.createdAt, status: 'running',
        bytes: progress.receivedBytes, totalBytes: progress.totalBytes, speed: progress.bytesPerSecond, eta: progress.etaSeconds,
        phase: progress.status };
    });
  }

  private storedBytes(row: Row) {
    return Object.keys(row.finished).reduce((sum, part) => sum + Math.min(RANGE_BYTES, row.job.sizeBytes - Number(part) * RANGE_BYTES), 0);
  }

  private progress(row: Row): RemoteDownloadProgress {
    const sampledAt = Date.now();
    const active = this.running.get(row.job.downloadId);
    const latest = Math.min(row.job.sizeBytes, active?.bytes ?? this.storedBytes(row));
    const samples = row.status === 'downloading' && active
      ? [...active.meter].filter(([second]) => second > sampledAt - SPEED_WINDOW) : [];
    const elapsed = samples.length ? sampledAt - samples[0]![0] : 0;
    const speed = elapsed >= 1000 ? Math.round(samples.reduce((sum, [, bytes]) => sum + bytes, 0) * 1000 / elapsed) : null;
    return {
      downloadId: row.job.downloadId, status: row.status,
      receivedBytes: row.status === 'completed' ? row.job.sizeBytes : latest,
      totalBytes: row.job.sizeBytes, sampledAt, bytesPerSecond: speed,
      etaSeconds: speed && latest < row.job.sizeBytes ? Math.ceil((row.job.sizeBytes - latest) / speed)
        : row.status === 'completed' ? 0 : null,
      ...(row.errorCode && { errorCode: row.errorCode }),
      ...(row.status === 'completed' && row.sha256 && { sha256: row.sha256 }),
    };
  }

  private finish(row: Row, status: 'completed' | 'failed' | 'cancelled', errorCode?: string) {
    row.status = status;
    if (errorCode) row.errorCode = errorCode;
    else delete row.errorCode;
    this.save(row);
    this.pending.add(row.job.downloadId);
  }

  private kick() {
    if (this.closing) return;
    clearTimeout(this.timer);
    const now = Date.now();
    let wake = false;
    for (const [id, row] of this.rows) {
      if (this.running.has(id)) continue;
      if (TERMINAL.has(row.status)) {
        if (row.stage) void this.cleanup(row);
        if (!row.stage && row.job.expiresAt + 86_400_000 <= now) {
          this.rows.delete(id);
          this.pending.delete(id);
          this.db.prepare('DELETE FROM remote_downloads WHERE id=?').run(id);
        }
        continue;
      }
      if (row.job.expiresAt <= now && row.status !== 'committing') {
        this.finish(row, 'failed', 'REMOTE_DOWNLOAD_ENDED');
        void this.cleanup(row);
        continue;
      }
      wake = true;
      if (!this.ready || this.running.size >= ACTIVE_JOBS) continue;
      const active: Running = {
        controller: new AbortController(), finished: Promise.resolve(),
        bytes: this.storedBytes(row), meter: new Map(), committing: false,
      };
      this.running.set(id, active);
      active.finished = this.run(row, active).finally(() => {
        this.running.delete(id);
        if (!this.closing && row.status !== 'waiting') this.kick();
      });
    }
    for (const id of this.pending) {
      const row = this.rows.get(id);
      if (!row || row.job.expiresAt <= now) { this.pending.delete(id); continue; }
      if (!this.ready) continue;
      try { this.report(row.job, this.progress(row)); } catch { /* Reconnect or retry. */ }
    }
    if (wake || this.pending.size) {
      this.timer = setTimeout(() => this.kick(), 2_000);
      this.timer.unref();
    }
  }

  private readonly cleaning = new Set<string>();
  private async cleanup(row: Row) {
    const id = row.job.downloadId;
    if (!row.stage || this.cleaning.has(id) || this.closing) return;
    this.cleaning.add(id);
    try {
      await removeStage(row.job, row.stage);
      delete row.stage;
      this.save(row);
    } catch {
      // Keep the stage reference for safe cleanup on the next wake/restart.
    } finally {
      this.cleaning.delete(id);
    }
  }

  private async run(row: Row, active: Running) {
    const job = row.job;
    const expires = AbortSignal.timeout(Math.max(1, job.expiresAt - Date.now()));
    const signal = AbortSignal.any([active.controller.signal, expires]);
    try {
      if (row.status === 'committing' && row.stage && row.sha256 &&
          await alreadyPublished(job, row.stage, row.sha256, active.controller.signal)) {
        this.finish(row, 'completed');
        return;
      }
      signal.throwIfAborted();
      const firstLease = await this.fetchLease(job);
      signal.throwIfAborted();
      if (!row.stage) {
        const stage = await createStage(job);
        if (this.closing || signal.aborted) {
          await removeStage(job, stage);
          signal.throwIfAborted();
        }
        row.stage = stage;
        this.save(row);
      }
      const stage = row.stage;
      await checkSpace(job.targetPath, job.sizeBytes - this.storedBytes(row));
      const file = await openStage(job, stage);
      try {
        row.status = 'downloading';
        this.save(row);
        await this.downloadRanges(row, active, file, signal, firstLease);
        signal.throwIfAborted();
        row.status = 'verifying';
        this.save(row);
        if ((await file.stat()).size !== job.sizeBytes) throw new DownloadError('DOWNLOAD_SIZE_MISMATCH');
        row.sha256 = await digestStage(file, signal, row.finished, RANGE_BYTES);
        if (job.expectedSha256 && row.sha256 !== job.expectedSha256) throw new DownloadError('DOWNLOAD_HASH_MISMATCH');
        await file.sync();
      } finally {
        await file.close();
      }
      // Recheck the authenticated session before exposing bytes at the destination.
      await this.fetchLease(job);
      signal.throwIfAborted();
      active.committing = true;
      row.status = 'committing';
      this.save(row);
      await publishStage(job, stage);
      this.finish(row, 'completed');
    } catch (error) {
      if (this.closing || row.status === 'cancelled') return;
      const reason = active.controller.signal.aborted ? active.controller.signal.reason : error;
      const code = expires.aborted ? 'REMOTE_DOWNLOAD_ENDED' : reason instanceof DownloadError ? reason.code :
        (reason as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'DOWNLOAD_TARGET_EXISTS' :
        (reason as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'DOWNLOAD_DISK_FULL' : 'DOWNLOAD_IO_FAILED';
      if (WAIT.has(code)) {
        row.status = 'waiting';
        this.save(row);
      } else {
        this.finish(row, 'failed', code);
      }
    } finally {
      if (TERMINAL.has(row.status)) await this.cleanup(row);
    }
  }

  private async downloadRanges(row: Row, active: Running, file: Awaited<ReturnType<typeof openStage>>,
    signal: AbortSignal, initialLease: RemoteDownloadLease) {
    const job = row.job;
    const total = Math.max(1, Math.ceil(job.sizeBytes / RANGE_BYTES));
    const failed = new AbortController();
    const allSignals = AbortSignal.any([signal, failed.signal]);
    let nextPart = 0;
    let lease: RemoteDownloadLease | undefined = initialLease;
    let renewing: Promise<RemoteDownloadLease> | undefined;
    const getLease = async () => {
      if (lease && lease.expiresAt > Date.now() + 150) return lease;
      renewing ??= this.fetchLease(job).finally(() => { renewing = undefined; });
      return lease = await renewing;
    };
    const receive = (bytes: number) => {
      active.bytes += bytes;
      const bucket = Math.floor(Date.now() / 1000) * 1000;
      active.meter.set(bucket, (active.meter.get(bucket) ?? 0) + bytes);
      for (const key of active.meter.keys()) if (key <= bucket - SPEED_WINDOW) active.meter.delete(key);
    };
    const worker = async () => {
      for (let part = nextPart++; part < total; part = nextPart++) {
        if (Object.hasOwn(row.finished, part)) continue;
        const start = part * RANGE_BYTES;
        const end = Math.min(job.sizeBytes, start + RANGE_BYTES) - 1;
        for (let attempt = 0;; attempt++) {
          allSignals.throwIfAborted();
          let received = 0;
          const current = await getLease();
          try {
            const hash = await readDownloadRange(job, current, file, start, end, allSignals, bytes => { received += bytes; receive(bytes); });
            await file.datasync();
            allSignals.throwIfAborted();
            row.finished[part] = hash;
            this.save(row);
            break;
          } catch (error) {
            active.bytes -= received;
            if (!(error instanceof DownloadError) || !error.retryable || attempt >= 3) throw error;
            if (error.code === 'DOWNLOAD_LEASE_REJECTED' && lease === current) lease = undefined;
            await delay(250 * 2 ** attempt, undefined, { signal: allSignals });
          }
        }
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(PARALLEL_RANGES, total) }, () => worker().catch(error => failed.abort(error))));
    allSignals.throwIfAborted();
  }
}
