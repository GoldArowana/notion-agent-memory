import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { canonicalHash, OperationConflictError } from '../domain/types.js';
import { formatTimeRange } from '../ai/segments.js';
import { isCurrentChunk, isExternalMediaChunk } from './content-chunks.js';
import { transaction } from './transaction.js';
import { isUntrustedPassage, type TrustTier, type WriteTrust } from '../security/memory-trust.js';

// Freeze the exact decision before touching Notion. Separate chunk claims protect
// overlapping time windows and workers without serializing unrelated scopes.
export const consolidationSchema = `
  CREATE TABLE memory_reflections (
    operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, scope TEXT,
    scheduled INTEGER NOT NULL CHECK(scheduled IN (0,1)), retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1)),
    plan_json TEXT CHECK(plan_json IS NULL OR json_valid(plan_json)), page_id TEXT
  ) STRICT;
  CREATE TABLE memory_reflection_evidence (
    chunk_id TEXT NOT NULL, content_hash TEXT NOT NULL,
    operation_id TEXT NOT NULL REFERENCES memory_reflections(operation_id) ON DELETE CASCADE,
    PRIMARY KEY(chunk_id,content_hash)
  ) STRICT;
  CREATE TABLE memory_reflection_scans (
    scope TEXT NOT NULL, slot TEXT NOT NULL, fingerprint TEXT NOT NULL,
    owner TEXT, retry_at INTEGER NOT NULL, PRIMARY KEY(scope,slot)
  ) STRICT;
`;

export interface ReflectionEvidence {
  trust_tier: TrustTier;
  data_source_id: string;
  page_id: string;
  title: string;
  scope: string;
  occurred_at: string;
  chunk_id: string;
  content_hash: string;
  chunk_kind: string;
  block_id: string | null;
  asset_id: string | null;
  heading_path: string[];
  start_ms: number | null;
  end_ms: number | null;
  time_range: string | null;
  page_number: number | null;
  speaker: string | null;
  url: string;
  excerpt: string;
}

export interface ReflectionPlan {
  title: string;
  text: string;
  memory_tier: 'semantic' | 'procedural';
  evidence: ReflectionEvidence[];
}
export interface ReflectionWitness {
  trust_tier?: TrustTier;
  data_source_id: string;
  chunk_id: string;
  fingerprint: string;
}
export interface FrozenReflection {
  plan: ReflectionPlan;
  witnesses: ReflectionWitness[];
}
export function witness(item: ReflectionEvidence): ReflectionWitness {
  // Keep the original fingerprint compatible with frozen version-seven plans.
  const { trust_tier, ...locator } = item;
  return {
    trust_tier,
    data_source_id: item.data_source_id,
    chunk_id: item.chunk_id,
    fingerprint: canonicalHash(locator),
  };
}
export class StaleReflectionError extends Error {}

const active = `s.status='active' AND s.memory_tier='episodic'
  AND s.epistemic_status NOT IN ('superseded','archived')
  AND julianday(s.valid_from)<=julianday('now')
  AND (s.valid_until IS NULL OR julianday(s.valid_until)>julianday('now'))`;
const available = `${isCurrentChunk} AND trim(u.content_text)<>'' AND NOT EXISTS
  (SELECT 1 FROM memory_reflection_evidence c WHERE c.chunk_id=u.chunk_id AND c.content_hash=u.content_hash)
  AND (u.block_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM content_chunks body WHERE body.page_id=u.page_id
    AND body.block_id IS NOT NULL AND trim(body.content_text)<>''))`;
const fields = `CASE WHEN ${isExternalMediaChunk} THEN 'external_untrusted' ELSE s.trust_tier END AS trust_tier,
  s.data_source_id,s.page_id,s.title,s.scope,s.occurred_at,u.chunk_id,u.content_hash,u.chunk_kind,
  u.block_id,u.asset_id,u.heading_path,u.start_ms,u.end_ms,u.page_number,u.speaker,
  substr(u.content_text,1,900) AS excerpt`;
const origin =
  ' FROM content_chunks u JOIN sources s USING(page_id) JOIN active_data_sources d USING(data_source_id) LEFT JOIN media_assets m ON m.block_id=u.block_id';

function evidence(row: Record<string, SQLInputValue>): ReflectionEvidence {
  const raw = row as unknown as Omit<ReflectionEvidence, 'heading_path' | 'time_range' | 'url'> & {
    heading_path: string;
  };
  return {
    ...raw,
    trust_tier: isUntrustedPassage(raw.trust_tier, raw) ? 'external_untrusted' : raw.trust_tier,
    heading_path: JSON.parse(raw.heading_path) as string[],
    time_range:
      raw.start_ms === null || raw.end_ms === null
        ? null
        : formatTimeRange(raw.start_ms, raw.end_ms),
    url:
      'https://www.notion.so/' +
      raw.page_id.replaceAll('-', '') +
      (raw.block_id ? '#' + raw.block_id.replaceAll('-', '') : ''),
  };
}

export class ConsolidationStore {
  constructor(private readonly db: DatabaseSync) {}

  scopes(scope?: string, since?: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.scope FROM sources s JOIN active_data_sources d USING(data_source_id)
      WHERE ${active} AND (? IS NULL OR s.scope=?) AND (? IS NULL OR julianday(s.occurred_at)>=julianday(?))
      AND EXISTS (SELECT 1 FROM content_chunks u WHERE u.page_id=s.page_id AND ${available})
      ORDER BY s.scope`,
      )
      .all(scope ?? null, scope ?? null, since ?? null, since ?? null);
    return rows.map((r) => String(r.scope));
  }

  *batches(
    scope: string,
    since?: string,
  ): Generator<{ slot: string; candidates: ReflectionEvidence[] }> {
    const pageQuery = this.db
      .prepare(`SELECT s.page_id FROM sources s JOIN active_data_sources d USING(data_source_id)
        WHERE ${active} AND s.scope=? AND (? IS NULL OR julianday(s.occurred_at)>=julianday(?))
        AND EXISTS (SELECT 1 FROM content_chunks u WHERE u.page_id=s.page_id AND ${available})
        ORDER BY julianday(s.occurred_at) DESC,s.page_id LIMIT 12 OFFSET ?`);
    const chunks = this.db.prepare(`SELECT ${fields}${origin} WHERE u.page_id=? AND ${available}
        AND ${active} AND s.scope=?
        ORDER BY u.block_id IS NULL,row_number() OVER (PARTITION BY u.chunk_kind ORDER BY u.chunk_index,u.chunk_id),
        u.asset_id IS NULL,u.chunk_index,u.chunk_id LIMIT 8 OFFSET ?`);
    for (let group = 0; ; group++) {
      const pages = pageQuery.all(scope, since ?? null, since ?? null, group * 12);
      if (!pages.length) break;
      for (let window = 0; ; window++) {
        // Close each SQLite snapshot before yielding to an external model.
        const sets = transaction(
          this.db,
          () => pages.map((p) => chunks.all(p.page_id!, scope, window * 8).map(evidence)),
          'read',
        );
        const candidates = sets.flat();
        if (candidates.length) yield { slot: group + '-' + window, candidates };
        if (sets.every((set) => set.length < 8)) break;
      }
      if (pages.length < 12) break;
    }
  }

  /** Check current source authorization, episode validity and the full locator after remote waits. */
  assertCurrent(witnesses: ReflectionWitness[]): WriteTrust {
    const expected = new Map(witnesses.map((item) => [item.chunk_id, item]));
    const rows = this.db
      .prepare(
        `SELECT ${fields}${origin} WHERE u.chunk_id IN (SELECT value FROM json_each(?))
      AND ${active} AND ${isCurrentChunk}`,
      )
      .all(JSON.stringify([...expected.keys()]))
      .map((row) => witness(evidence(row)));
    if (
      rows.length !== expected.size ||
      rows.some((row) => {
        const prior = expected.get(row.chunk_id);
        return (
          !prior ||
          prior.fingerprint !== row.fingerprint ||
          (prior.trust_tier !== undefined && prior.trust_tier !== row.trust_tier)
        );
      })
    )
      throw new StaleReflectionError('Reflection evidence changed or is outside the active scope');
    return rows.some((row) => row.trust_tier === 'external_untrusted')
      ? 'external_untrusted'
      : 'agent_inferred';
  }

  assertBeforeWrite(id: string, witnesses: ReflectionWitness[]) {
    if (
      !this.db
        .prepare('SELECT 1 FROM memory_reflections WHERE operation_id=? AND retired=0')
        .get(id)
    )
      throw new StaleReflectionError('Reflection is retired');
    this.assertCurrent(witnesses);
  }

  read(operationId: string, requestHash: string) {
    const row = this.db
      .prepare(
        'SELECT request_hash,plan_json,page_id,retired FROM memory_reflections WHERE operation_id=?',
      )
      .get(operationId);
    if (!row) return null;
    if (row.request_hash !== requestHash)
      throw new OperationConflictError('operation_id belongs to a different reflection request');
    if (row.retired)
      throw new Error(
        'Reflection was retired before publication; select current evidence with a new operation_id',
      );
    const frozen =
      row.plan_json === null ? null : (JSON.parse(String(row.plan_json)) as FrozenReflection);
    if (frozen) this.assertCurrent(frozen.witnesses);
    const pageId = row.page_id === null ? null : String(row.page_id);
    if (
      pageId &&
      !this.db
        .prepare(
          `SELECT 1 FROM sources JOIN active_data_sources USING(data_source_id)
      WHERE page_id=? AND status='active' AND scope=?`,
        )
        .get(pageId, frozen!.plan.evidence[0]!.scope)
    )
      throw new Error('Reflected memory is outside the active scope');
    return { frozen, pageId };
  }

  reserve(
    operationId: string,
    requestHash: string,
    frozen: FrozenReflection | null,
    scheduled: boolean,
  ) {
    return transaction(this.db, () => {
      const replay = this.read(operationId, requestHash);
      if (replay) return replay;
      if (frozen) this.assertCurrent(frozen.witnesses);
      const plan = frozen?.plan;
      this.db
        .prepare(
          'INSERT INTO memory_reflections(operation_id,request_hash,scope,scheduled,plan_json) VALUES(?,?,?,?,?)',
        )
        .run(
          operationId,
          requestHash,
          plan?.evidence[0]!.scope ?? null,
          Number(scheduled),
          frozen ? JSON.stringify(frozen) : null,
        );
      const claim = this.db
        .prepare(`INSERT INTO memory_reflection_evidence(chunk_id,content_hash,operation_id)
        VALUES(?,?,?) ON CONFLICT(chunk_id,content_hash) DO NOTHING`);
      for (const item of plan?.evidence ?? []) {
        if (!claim.run(item.chunk_id, item.content_hash, operationId).changes)
          throw new OperationConflictError(
            'Another reflection already selected this evidence; retry selection',
          );
      }
      return { frozen, pageId: null };
    });
  }

  complete(operationId: string, frozen: FrozenReflection, pageId: string, link: () => void) {
    transaction(this.db, () => {
      this.assertBeforeWrite(operationId, frozen.witnesses);
      link();
      const ack = this.db
        .prepare(
          `UPDATE memory_reflections SET page_id=?
        WHERE operation_id=? AND (page_id IS NULL OR page_id=?)`,
        )
        .run(pageId, operationId, pageId);
      if (!ack.changes) throw new Error('Reflection receipt changed');
    });
  }

  /** A narrowed reader must never cancel another worker's plan. Ordinary write
   * receipts fence any child that might already have changed Notion. */
  retireIfUnsent(operationId: string, hash: string, childId: string, stale: boolean) {
    transaction(this.db, () => {
      const changed = this.db
        .prepare(
          `UPDATE memory_reflections SET plan_json=NULL,retired=1
        WHERE operation_id=? AND request_hash=? AND page_id IS NULL AND retired=0 AND plan_json IS NOT NULL
        AND (? OR EXISTS (SELECT 1 FROM memory_operations WHERE operation_id=? AND state='failed'))
        AND NOT EXISTS (SELECT 1 FROM json_each(plan_json,'$.witnesses') witness
          WHERE json_extract(witness.value,'$.data_source_id') NOT IN (SELECT data_source_id FROM connection_source_ids))
        AND NOT EXISTS (SELECT 1 FROM memory_operations m WHERE m.operation_id=? AND
          (m.state IN ('completed','review') OR EXISTS (SELECT 1 FROM write_operations w
          WHERE w.operation_id IN (m.create_id,m.update_id) AND w.state IN ('pending','completed'))))`,
        )
        .run(operationId, hash, Number(stale), childId, childId).changes;
      if (changed)
        this.db
          .prepare('DELETE FROM memory_reflection_evidence WHERE operation_id=?')
          .run(operationId);
    });
  }

  scheduledPending(): string[] {
    return this.db
      .prepare(
        `SELECT operation_id FROM memory_reflections WHERE scheduled=1
      AND plan_json IS NOT NULL AND page_id IS NULL ORDER BY rowid`,
      )
      .all()
      .map((r) => String(r.operation_id));
  }

  lastScheduledScope(): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM sync_state WHERE key='memory_reflection_scope'")
      .get();
    return row ? String(row.value) : undefined;
  }

  // A null owner records a definite abstention for this exact model input. A
  // provider outage or interrupted call backs off before the next worker can try.
  beginScan(scope: string, slot: string, fingerprint: string, owner: string): boolean {
    return transaction(this.db, () => {
      const changed = this.db
        .prepare(
          `INSERT INTO memory_reflection_scans(scope,slot,fingerprint,owner,retry_at)
        VALUES(?,?,?,?,?) ON CONFLICT(scope,slot) DO UPDATE SET fingerprint=excluded.fingerprint,owner=excluded.owner,retry_at=excluded.retry_at
        WHERE fingerprint<>excluded.fingerprint OR (owner IS NOT NULL AND retry_at<=?)`,
        )
        .run(scope, slot, fingerprint, owner, Date.now() + 300_000, Date.now()).changes;
      if (changed)
        this.db
          .prepare(
            `INSERT INTO sync_state(key,value) VALUES('memory_reflection_scope',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          )
          .run(scope);
      return !!changed;
    });
  }

  markAbstention(scope: string, slot: string, owner: string) {
    this.db
      .prepare(
        'UPDATE memory_reflection_scans SET owner=NULL,retry_at=0 WHERE scope=? AND slot=? AND owner=?',
      )
      .run(scope, slot, owner);
  }
}
