import {
  runWithLease,
  type AnalysisCapabilities,
  type ClaimedJob,
  type EmbeddingEnabled,
  type SyncJobs,
} from '../storage/sync-jobs.js';
import type { SyncEngine } from './sync-engine.js';

interface SchedulerOptions {
  jobs: SyncJobs;
  recoverWriteRepairs?: () => boolean;
  dataSources: () => readonly { data_source_id: string; last_full_reconcile_at: string | null }[];
  runJob: (job: ClaimedJob) => Promise<unknown>;
  intervalSeconds?: number;
  analysisCapabilities?: AnalysisCapabilities;
  embeddingEnabled?: EmbeddingEnabled;
  onError?: (error: unknown) => void;
}

export function runSyncJob(
  engine: SyncEngine,
  job: ClaimedJob,
  mirror?: (assetId: string, claim: ClaimedJob) => Promise<unknown>,
  analyze?: (blockId: string, claim: ClaimedJob) => Promise<unknown>,
  embed?: (pageId: string, claim: ClaimedJob) => Promise<unknown>,
) {
  if (job.job_type === 'embed_chunks') {
    if (!embed) throw new Error('Embedding is not configured for this worker');
    return embed(job.target_id, job);
  }
  if (job.job_type === 'analyze_asset') {
    if (!analyze) throw new Error('AI perception is not configured for this worker');
    return analyze(job.target_id, job);
  }
  if (job.job_type === 'mirror_asset') {
    if (!mirror) throw new Error('Asset mirror is not configured for this worker');
    return mirror(job.target_id, job);
  }
  if (job.job_type === 'sync_page') {
    const minimum = job.payload.minimum_edited_time;
    return engine.sync(
      { page_id: job.target_id },
      typeof minimum === 'string' ? minimum : undefined,
    );
  }
  return engine.sync({
    mode: job.job_type === 'incremental_sweep' ? 'incremental' : 'tombstone_sweep',
    data_source_id: job.target_id,
  });
}

/** Constructing a scheduler is passive. A worker or webhook host starts it explicitly. */
export class SyncScheduler {
  private started = false;
  private stopping: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dueAt = Infinity;
  private readonly inflight = new Set<Promise<void>>();
  private activeBulkJobs = 0;
  private readonly intervalMs: number;
  private readonly inventoryMs: number;
  private nextSweep = -Infinity;
  private nextInventory = -Infinity;
  private readonly inventoryRequested = new Map<string, number>();

  constructor(private readonly options: SchedulerOptions) {
    this.intervalMs = (options.intervalSeconds ?? 0) * 1000;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 0) {
      throw new Error('Invalid background sync interval');
    }
    this.inventoryMs = Math.max(3_600_000, this.intervalMs * 10);
  }

  start(): void {
    if (this.started) return;
    if (this.stopping) throw new Error('Sync scheduler is stopping');
    this.started = true;
    this.wake();
  }

  /** A committed webhook job preempts a future periodic or backoff timer. */
  wake(): void {
    this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (!this.started || !Number.isFinite(delayMs)) return;
    const delay = Math.max(0, Math.min(2_147_483_647, delayMs));
    const dueAt = Date.now() + delay;
    if (this.timer && this.dueAt <= dueAt) return;
    clearTimeout(this.timer);
    this.dueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.dueAt = Infinity;
      this.pump();
    }, delay);
  }

  private enqueueSweeps(now: number): number {
    if (!this.intervalMs) return Infinity;
    const incremental = now >= this.nextSweep;
    if (incremental || now >= this.nextInventory) {
      let nextInventory = Infinity;
      for (const source of this.options.dataSources()) {
        const target_id = source.data_source_id;
        if (incremental)
          this.options.jobs.enqueue({ job_type: 'incremental_sweep', target_id, priority: 10 });
        const lastScan = Date.parse(source.last_full_reconcile_at ?? '');
        const lastRequest = this.inventoryRequested.get(target_id) ?? -Infinity;
        let due =
          Math.max(Number.isFinite(lastScan) ? lastScan : -Infinity, lastRequest) +
          this.inventoryMs;
        if (now >= due) {
          this.options.jobs.enqueue({ job_type: 'tombstone_reconcile', target_id, priority: 5 });
          this.inventoryRequested.set(target_id, now);
          due = now + this.inventoryMs;
        }
        nextInventory = Math.min(nextInventory, due);
      }
      if (incremental) this.nextSweep = now + this.intervalMs;
      this.nextInventory = nextInventory;
    }
    return Math.min(this.nextSweep, this.nextInventory) - now;
  }

  private pump(): void {
    const { jobs } = this.options;
    try {
      const periodicDelay = this.enqueueSweeps(Date.now());
      if (this.options.recoverWriteRepairs?.() === false)
        this.report(new Error('Confirmed write cache repair will retry'));
      while (this.started && this.inflight.size < 3) {
        // Two slow media transfers or imports leave one lane for a page notification.
        const job = jobs.claim(
          this.activeBulkJobs >= 2,
          this.options.analysisCapabilities,
          this.options.embeddingEnabled,
        );
        if (!job) break;
        const bulk = job.job_type !== 'sync_page';
        if (bulk) this.activeBulkJobs++;
        const task = Promise.resolve().then(() => this.execute(job));
        this.inflight.add(task);
        void task.finally(() => {
          if (bulk) this.activeBulkJobs--;
          this.inflight.delete(task);
          this.wake();
        });
      }
      // Busy workers wake the pump on settlement. Delayed retries and expired leases
      // must wake even in webhook-only mode, when no periodic sweep is configured.
      // A foreground MCP process sharing this SQLite file can enqueue a new asset
      // while a standalone webhook worker is idle; that process cannot call wake().
      const queueDelay =
        this.inflight.size < 3
          ? Math.min(
              5000,
              jobs.nextDelayMs(
                this.activeBulkJobs >= 2,
                this.options.analysisCapabilities,
                this.options.embeddingEnabled,
              ) ?? Infinity,
            )
          : Infinity;
      this.schedule(Math.min(periodicDelay, queueDelay));
    } catch (error) {
      this.report(error);
      this.schedule(1000);
    }
  }

  private report(error: unknown): void {
    this.options.onError?.(error);
  }

  private async execute(job: ClaimedJob): Promise<void> {
    const { jobs, runJob } = this.options;
    try {
      await runWithLease(
        jobs,
        job,
        () => runJob(job),
        (error) => this.report(error),
      );
    } catch {
      // The queue records the failure. Avoid logging signed URLs from download errors.
      this.report(new Error(`Background ${job.job_type} job did not complete`));
    }
  }

  /** Stop acquiring work and keep renewing outstanding claims until their work settles. */
  async stop(): Promise<void> {
    this.started = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dueAt = Infinity;
    this.stopping ??= Promise.all(this.inflight).then(() => undefined);
    await this.stopping;
    this.stopping = undefined;
  }
}
