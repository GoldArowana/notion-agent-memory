import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeId } from '../domain/types.js';
import { transaction } from './transaction.js';

function tableSchema(name: 'sync_jobs' | 'sync_jobs_new', version: 3 | 4 | 5): string {
  const types = ["'sync_page'", "'incremental_sweep'", "'tombstone_reconcile'"];
  if (version >= 4) types.push("'mirror_asset'");
  if (version >= 5) types.push("'analyze_asset'");
  return `CREATE TABLE ${name} (
    job_id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL CHECK(job_type IN (${types.join(',')})),
    target_id TEXT NOT NULL, priority INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','dead_letter')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
    next_run_at TEXT NOT NULL, last_error TEXT,
    payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    lease_token TEXT, lease_expires_at TEXT, needs_followup INTEGER NOT NULL DEFAULT 0,
    CHECK ((status='running') = (lease_token IS NOT NULL)),
    CHECK ((status='running') = (lease_expires_at IS NOT NULL))
  ) STRICT;`;
}

const indexes = `
  CREATE UNIQUE INDEX sync_jobs_active_target ON sync_jobs(job_type,target_id) WHERE status IN ('queued','running');
  CREATE INDEX sync_jobs_schedule ON sync_jobs(next_run_at) WHERE status='queued';
  CREATE INDEX sync_jobs_claim_order ON sync_jobs(priority DESC,next_run_at,created_at,job_id) WHERE status='queued';
  CREATE INDEX sync_jobs_counts ON sync_jobs(status) WHERE status IN ('queued','running','dead_letter');
  CREATE INDEX sync_jobs_expiry ON sync_jobs(lease_expires_at) WHERE status='running';
`;
const inbox =
  'CREATE TABLE sync_webhook_events (event_id TEXT PRIMARY KEY, received_at TEXT NOT NULL) STRICT;';
export const SYNC_JOBS_SCHEMA_V3 = tableSchema('sync_jobs', 3) + indexes + inbox;
export const SYNC_JOBS_SCHEMA = tableSchema('sync_jobs', 5) + indexes + inbox;

/** SQLite cannot amend a CHECK in place. The old and new job layouts have identical columns. */
function migrateJobs(db: DatabaseSync, version: 4 | 5): void {
  db.exec(tableSchema('sync_jobs_new', version));
  db.exec(`INSERT INTO sync_jobs_new SELECT * FROM sync_jobs;
    DROP TABLE sync_jobs; ALTER TABLE sync_jobs_new RENAME TO sync_jobs;`);
  db.exec(indexes);
}
export const migrateMirrorJobs = (db: DatabaseSync): void => migrateJobs(db, 4);
export const migrateAnalysisJobs = (db: DatabaseSync): void => migrateJobs(db, 5);

export const JOB_LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;
const mirrorPending = "s.status='active' AND a.mirror_eligible=1 AND a.blob_sha256 IS NULL";
const eligibleMirrorBlocks = `SELECT a.block_id FROM media_assets a JOIN sources s USING(page_id)
  JOIN active_data_sources d USING(data_source_id) WHERE ${mirrorPending}`;
// Recovery operates on global job state. Another connection may still be authorized to run a job.
const unfinishedMirror = `SELECT 1 FROM media_assets a JOIN sources s USING(page_id) WHERE ${mirrorPending}`;
const analyzable = `s.status='active' AND a.blob_sha256 IS NOT NULL AND a.modality IN ('image','audio','video','pdf')`;
// Indexed media can still have a leased job after cache commit and before optional enrichment / ACK.
const unfinishedAnalysis = `SELECT 1 FROM media_assets a JOIN sources s USING(page_id) WHERE ${analyzable}`;

export interface AnalysisCapabilities {
  vision: boolean;
  asr: boolean;
}
interface AnalysisFilter {
  blockId?: string;
  pageId?: string;
  dueByMs?: number;
}

function supportedModalities(caps?: AnalysisCapabilities): string {
  if (caps?.vision && caps.asr) return '1';
  if (caps?.vision) return "a.modality IN ('image','pdf','video')";
  if (caps?.asr) return "a.modality IN ('audio','video')";
  return '0';
}

export interface JobInput {
  job_type:
    'sync_page' | 'incremental_sweep' | 'tombstone_reconcile' | 'mirror_asset' | 'analyze_asset';
  target_id: string;
  priority?: number;
  payload?: Record<string, unknown>;
}
export interface ClaimedJob extends JobInput {
  job_id: string;
  priority: number;
  payload: Record<string, unknown>;
  attempts: number;
  lease_token: string;
}
type Lease = Pick<ClaimedJob, 'job_id' | 'lease_token'>;

interface JobRow {
  job_id: string;
  job_type: JobInput['job_type'];
  target_id: string;
  priority: number;
  payload_json: string;
  attempts: number;
  lease_token: string;
  needs_followup: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export class SyncJobs {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
    private readonly assetScope?: { mirrorExternalMedia: boolean },
  ) {
    this.recoverExpired();
  }

  enqueue(input: JobInput): string {
    return transaction(this.db, () => this.upsert(input, iso(this.now()), false));
  }

  /** Called within the page snapshot transaction. A changed binding needs a new pass even if leased. */
  enqueueMirrorInTransaction(blockId: string, changed = false): string {
    return this.upsert({ job_type: 'mirror_asset', target_id: blockId }, iso(this.now()), changed);
  }

  enqueueAnalysisInTransaction(blockId: string, changed = false): string {
    return this.upsert({ job_type: 'analyze_asset', target_id: blockId }, iso(this.now()), changed);
  }

  /** A targeted manual retry may bypass its backoff, but never displaces the active worker. */
  requestMirror(blockId: string): string | null {
    const target = normalizeId(blockId);
    return transaction(this.db, () => {
      if (
        this.assetScope &&
        !this.db.prepare(this.eligibleAssetQuery() + ' AND a.block_id=?').get(target)
      )
        return null;
      const id = this.enqueueMirrorInTransaction(target);
      this.db
        .prepare("UPDATE sync_jobs SET next_run_at=? WHERE job_id=? AND status='queued'")
        .run(iso(this.now()), id);
      return id;
    });
  }

  /** One receipt covers the whole fan-out. Invalid jobs roll back both it and its siblings. */
  enqueueEvent(eventId: string, jobs: readonly JobInput[]): boolean {
    if (!eventId || eventId.length > 256) throw new Error('Invalid webhook event ID');
    return transaction(this.db, () => {
      const time = iso(this.now());
      const receipt = this.db
        .prepare(
          'INSERT INTO sync_webhook_events(event_id,received_at) VALUES(?,?) ON CONFLICT DO NOTHING',
        )
        .run(eventId, time);
      if (!receipt.changes) return false;
      for (const input of jobs) this.upsert(input, time, true);
      return true;
    });
  }

  private upsert(input: JobInput, time: string, event: boolean): string {
    const target = normalizeId(input.target_id);
    const payload = JSON.stringify(input.job_type === 'analyze_asset' ? {} : (input.payload ?? {}));
    const row = this.db
      .prepare(
        `
      INSERT INTO sync_jobs(job_id,job_type,target_id,priority,status,next_run_at,payload_json,created_at,updated_at)
      VALUES(?,?,?,?,'queued',?,?,?,?)
      ON CONFLICT(job_type,target_id) WHERE status IN ('queued','running') DO UPDATE SET
        priority=max(priority,excluded.priority), updated_at=excluded.updated_at,
        payload_json=CASE WHEN ? THEN excluded.payload_json ELSE payload_json END,
        needs_followup=CASE WHEN ? AND status='running' THEN 1 ELSE needs_followup END
      RETURNING job_id`,
      )
      .get(
        randomUUID(),
        input.job_type,
        target,
        input.priority ?? 0,
        time,
        payload,
        time,
        time,
        Number(event),
        Number(event),
      );
    return String(row!.job_id);
  }

  /** Allocate a new lease token and count an attempt in the same transaction as the claim. */
  claim(onlyPages = false, capabilities?: AnalysisCapabilities): ClaimedJob | null {
    return this.claimMatching(this.workerFilter(onlyPages, capabilities));
  }

  private workerFilter(onlyPages: boolean, capabilities?: AnalysisCapabilities): string {
    if (onlyPages) return "AND job_type='sync_page'";
    const allow = supportedModalities(capabilities) !== '0';
    const analysis = allow
      ? `AND (job_type<>'analyze_asset' OR EXISTS (${this.analysisQuery(capabilities)} AND a.block_id=sync_jobs.target_id))`
      : "AND job_type<>'analyze_asset'";
    return this.assetEligibility() + ' ' + analysis;
  }

  private analysisQuery(capabilities?: AnalysisCapabilities): string {
    return `SELECT a.block_id FROM media_assets a JOIN sources s USING(page_id)
      JOIN active_data_sources d USING(data_source_id) WHERE ${analyzable}
      AND ${supportedModalities(capabilities)}`;
  }

  claimAnalysis(
    capabilities: AnalysisCapabilities,
    filter: AnalysisFilter = {},
  ): ClaimedJob | null {
    if (supportedModalities(capabilities) === '0') return null;
    const ids: string[] = [];
    let query = this.analysisQuery(capabilities);
    if (filter.blockId !== undefined) {
      query += ' AND a.block_id=?';
      ids.push(normalizeId(filter.blockId));
    }
    if (filter.pageId !== undefined) {
      query += ' AND a.page_id=?';
      ids.push(normalizeId(filter.pageId));
    }
    return this.claimMatching(
      `AND job_type='analyze_asset' AND EXISTS (${query} AND a.block_id=sync_jobs.target_id)`,
      ids,
      filter.dueByMs,
    );
  }

  /** A foreground call can reuse a cached result or force analysis of an indexed asset.
   * Reserve the job atomically. Never persist the caller's optional remote write authorization. */
  claimTargetAnalysis(blockId: string, capabilities: AnalysisCapabilities): ClaimedJob | null {
    if (supportedModalities(capabilities) === '0') return null;
    const id = normalizeId(blockId);
    return transaction(this.db, () => {
      if (!this.db.prepare(this.analysisQuery(capabilities) + ' AND a.block_id=?').get(id))
        return null;
      const now = this.now();
      this.recover(now);
      const job = this.enqueueAnalysisInTransaction(id);
      this.db
        .prepare("UPDATE sync_jobs SET next_run_at=? WHERE job_id=? AND status='queued'")
        .run(iso(now), job);
      return this.leaseNext('AND job_id=?', [job], now, now);
    });
  }

  claimMirror(blockId?: string, pageId?: string, dueByMs?: number): ClaimedJob | null {
    const conditions = ["AND job_type='mirror_asset'", this.assetEligibility()];
    const ids: string[] = [];
    if (blockId !== undefined) {
      conditions.push('AND target_id=?');
      ids.push(normalizeId(blockId));
    }
    if (pageId !== undefined) {
      conditions.push('AND target_id IN (SELECT block_id FROM media_assets WHERE page_id=?)');
      ids.push(normalizeId(pageId));
    }
    return this.claimMatching(conditions.join(' '), ids, dueByMs);
  }

  private assetEligibility(): string {
    return this.assetScope
      ? `AND (job_type<>'mirror_asset' OR EXISTS (${this.eligibleAssetQuery()} AND a.block_id=sync_jobs.target_id))`
      : '';
  }

  private eligibleAssetQuery(): string {
    return (
      eligibleMirrorBlocks +
      (this.assetScope?.mirrorExternalMedia === false ? " AND a.hosting_type='notion_hosted'" : '')
    );
  }

  private claimMatching(filter: string, ids: string[] = [], dueByMs = Infinity): ClaimedJob | null {
    return transaction(this.db, () => {
      const now = this.now();
      this.recover(now);
      return this.leaseNext(filter, ids, dueByMs, now);
    });
  }

  private leaseNext(
    filter: string,
    ids: string[],
    dueByMs: number,
    now: number,
  ): ClaimedJob | null {
    const time = iso(now);
    const row = this.db
      .prepare(
        `
        UPDATE sync_jobs SET status='running', attempts=attempts+1, updated_at=?,
          lease_token=?, lease_expires_at=? WHERE job_id=(
            SELECT job_id FROM sync_jobs WHERE status='queued' AND next_run_at<=? ${filter}
            ORDER BY priority DESC, next_run_at, created_at, job_id LIMIT 1)
        RETURNING job_id,job_type,target_id,priority,payload_json,attempts,lease_token
      `,
      )
      .get(
        time,
        randomUUID(),
        iso(now + JOB_LEASE_MS),
        iso(Math.min(dueByMs, now)),
        ...ids,
      ) as unknown as JobRow | undefined;
    if (!row) return null;
    const { job_id, job_type, target_id, priority, attempts, lease_token } = row;
    return {
      job_id,
      job_type,
      target_id,
      priority,
      attempts,
      lease_token,
      payload: JSON.parse(row.payload_json),
    };
  }

  renew(job: Lease): boolean {
    const now = this.now();
    return (
      this.db
        .prepare(
          `UPDATE sync_jobs SET lease_expires_at=?, updated_at=?
      WHERE job_id=? AND lease_token=? AND status='running' AND lease_expires_at>?`,
        )
        .run(iso(now + JOB_LEASE_MS), iso(now), job.job_id, job.lease_token, iso(now)).changes === 1
    );
  }

  complete(job: Lease): boolean {
    const time = iso(this.now());
    // A newer notification may have arrived after the worker fetched the remote state.
    const followup = this.assetScope
      ? `needs_followup AND (job_type<>'mirror_asset' OR EXISTS (${unfinishedMirror} AND a.block_id=sync_jobs.target_id))
         AND (job_type<>'analyze_asset' OR EXISTS (${unfinishedAnalysis} AND a.block_id=sync_jobs.target_id))`
      : 'needs_followup';
    return (
      this.db
        .prepare(
          `UPDATE sync_jobs SET status=CASE WHEN ${followup} THEN 'queued' ELSE 'completed' END,
      attempts=CASE WHEN ${followup} THEN 0 ELSE attempts END, needs_followup=0,
      lease_token=NULL, lease_expires_at=NULL, next_run_at=?, updated_at=?, last_error=NULL
      WHERE job_id=? AND lease_token=? AND status='running' AND lease_expires_at>?`,
        )
        .run(time, time, job.job_id, job.lease_token, time).changes === 1
    );
  }

  fail(job: Lease, error: unknown): boolean {
    return transaction(this.db, () => {
      const now = this.now();
      const row = this.db
        .prepare(
          `SELECT * FROM sync_jobs WHERE job_id=? AND lease_token=?
        AND status='running' AND lease_expires_at>?`,
        )
        .get(job.job_id, job.lease_token, iso(now)) as unknown as JobRow | undefined;
      if (!row) return false;
      const message =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : 'Sync job failed';
      // Download and SDK errors can contain signed query strings, local paths and headers.
      // The binding stores a safe diagnostic; the shared queue never persists the raw transport error.
      this.retry(
        row,
        now,
        row.job_type === 'mirror_asset'
          ? 'Asset mirror failed'
          : row.job_type === 'analyze_asset'
            ? 'Asset analysis failed'
            : message.slice(0, 512),
      );
      return true;
    });
  }

  private retry(row: JobRow, now: number, error: string): void {
    // A worker can commit the blob binding and crash before acknowledging its lease.
    // An already bound or removed attachment has no transfer left to retry.
    const remaining =
      row.job_type === 'mirror_asset'
        ? unfinishedMirror
        : row.job_type === 'analyze_asset'
          ? unfinishedAnalysis
          : null;
    if (
      this.assetScope &&
      remaining &&
      !this.db.prepare(remaining + ' AND a.block_id=?').get(row.target_id)
    ) {
      this.db
        .prepare(
          `UPDATE sync_jobs SET status='completed', needs_followup=0,
        lease_token=NULL, lease_expires_at=NULL, last_error=NULL, updated_at=? WHERE job_id=?`,
        )
        .run(iso(now), row.job_id);
      return;
    }
    const exhausted = row.attempts >= MAX_ATTEMPTS;
    const next = exhausted ? now : now + 1000 * 2 ** (row.attempts - 1);
    this.db
      .prepare(
        `UPDATE sync_jobs SET status=?, next_run_at=?, last_error=?, updated_at=?,
      lease_token=NULL, lease_expires_at=NULL, needs_followup=0 WHERE job_id=?`,
      )
      .run(exhausted ? 'dead_letter' : 'queued', iso(next), error, iso(now), row.job_id);
    // A notification received during the fifth attempt still deserves its own run.
    if (exhausted && row.needs_followup) {
      this.upsert(
        {
          job_type: row.job_type,
          target_id: row.target_id,
          priority: row.priority,
          payload: JSON.parse(row.payload_json),
        },
        iso(now),
        false,
      );
    }
  }

  private recover(now: number): number {
    const rows = this.db
      .prepare(`SELECT * FROM sync_jobs WHERE status='running' AND lease_expires_at<=?`)
      .all(iso(now)) as unknown as JobRow[];
    for (const row of rows) this.retry(row, now, 'Worker lease expired');
    return rows.length;
  }

  recoverExpired(): number {
    return transaction(this.db, () => this.recover(this.now()));
  }

  nextDelayMs(onlyPages = false, capabilities?: AnalysisCapabilities): number | null {
    const row = this.db
      .prepare(
        `SELECT min(due) AS due FROM (
      SELECT min(next_run_at) AS due FROM sync_jobs WHERE status='queued' ${this.workerFilter(onlyPages, capabilities)}
      UNION ALL SELECT min(lease_expires_at) FROM sync_jobs WHERE status='running'
    )`,
      )
      .get();
    return row?.due ? Math.max(0, Date.parse(String(row.due)) - this.now()) : null;
  }

  counts(): { queued: number; running: number; dead_letter: number } {
    const totals = { queued: 0, running: 0, dead_letter: 0 };
    for (const row of this.db
      .prepare(
        `SELECT status,count(*) AS total FROM sync_jobs
      WHERE status IN ('queued','running','dead_letter') GROUP BY status`,
      )
      .all()) {
      totals[row.status as keyof typeof totals] = Number(row.total);
    }
    return totals;
  }
}

/** Keep long transfers leased, and settle once for either an MCP caller or a background worker. */
export async function runWithLease<T>(
  jobs: SyncJobs,
  job: ClaimedJob,
  run: () => Promise<T>,
  onLeaseError?: (error: unknown) => void,
): Promise<T> {
  const heartbeat = setInterval(
    () => {
      try {
        if (!jobs.renew(job)) clearInterval(heartbeat);
      } catch (error) {
        onLeaseError?.(error);
      }
    },
    Math.floor(JOB_LEASE_MS / 3),
  );
  try {
    let result: T;
    try {
      result = await run();
    } catch (error) {
      if (!jobs.fail(job, error)) throw new Error('Sync job lease expired');
      throw error;
    }
    if (!jobs.complete(job)) throw new Error('Sync job lease expired');
    return result;
  } finally {
    clearInterval(heartbeat);
  }
}
