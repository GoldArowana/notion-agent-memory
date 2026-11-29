import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeId } from '../domain/types.js';
import { transaction } from './transaction.js';

export const SYNC_JOBS_SCHEMA = `
  CREATE TABLE sync_jobs (
    job_id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL CHECK(job_type IN ('sync_page','incremental_sweep','tombstone_reconcile')),
    target_id TEXT NOT NULL, priority INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','dead_letter')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
    next_run_at TEXT NOT NULL, last_error TEXT,
    payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    lease_token TEXT, lease_expires_at TEXT, needs_followup INTEGER NOT NULL DEFAULT 0,
    CHECK ((status='running') = (lease_token IS NOT NULL)),
    CHECK ((status='running') = (lease_expires_at IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX sync_jobs_active_target ON sync_jobs(job_type,target_id) WHERE status IN ('queued','running');
  CREATE INDEX sync_jobs_schedule ON sync_jobs(next_run_at) WHERE status='queued';
  CREATE INDEX sync_jobs_claim_order ON sync_jobs(priority DESC,next_run_at,created_at,job_id) WHERE status='queued';
  CREATE INDEX sync_jobs_counts ON sync_jobs(status) WHERE status IN ('queued','running','dead_letter');
  CREATE INDEX sync_jobs_expiry ON sync_jobs(lease_expires_at) WHERE status='running';
  CREATE TABLE sync_webhook_events (event_id TEXT PRIMARY KEY, received_at TEXT NOT NULL) STRICT;
`;

export const JOB_LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;

export interface JobInput {
  job_type: 'sync_page' | 'incremental_sweep' | 'tombstone_reconcile';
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
  ) {
    this.recoverExpired();
  }

  enqueue(input: JobInput): string {
    return transaction(this.db, () => this.upsert(input, iso(this.now()), false));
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
    const payload = JSON.stringify(input.payload ?? {});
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
  claim(onlyPages = false): ClaimedJob | null {
    return transaction(this.db, () => {
      const now = this.now();
      const time = iso(now);
      this.recover(now);
      const row = this.db
        .prepare(
          `
        UPDATE sync_jobs SET status='running', attempts=attempts+1, updated_at=?,
          lease_token=?, lease_expires_at=? WHERE job_id=(
            SELECT job_id FROM sync_jobs WHERE status='queued' AND next_run_at<=? ${onlyPages ? "AND job_type='sync_page'" : ''}
            ORDER BY priority DESC, next_run_at, created_at, job_id LIMIT 1)
        RETURNING job_id,job_type,target_id,priority,payload_json,attempts,lease_token
      `,
        )
        .get(time, randomUUID(), iso(now + JOB_LEASE_MS), time) as unknown as JobRow | undefined;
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
    });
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
    return (
      this.db
        .prepare(
          `UPDATE sync_jobs SET status=CASE WHEN needs_followup THEN 'queued' ELSE 'completed' END,
      attempts=CASE WHEN needs_followup THEN 0 ELSE attempts END, needs_followup=0,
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
      this.retry(row, now, message.slice(0, 512));
      return true;
    });
  }

  private retry(row: JobRow, now: number, error: string): void {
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

  nextDelayMs(onlyPages = false): number | null {
    const row = this.db
      .prepare(
        `SELECT min(due) AS due FROM (
      SELECT min(next_run_at) AS due FROM sync_jobs WHERE status='queued' ${onlyPages ? "AND job_type='sync_page'" : ''}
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
