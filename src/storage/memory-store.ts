import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  canonicalHash,
  normalizeId,
  type MemoryFields,
  type MemoryTier,
  type EpistemicStatus,
  type Kind,
} from '../domain/types.js';
import { readMemoryProperties } from '../notion/memory-properties.js';
import { edgeSchema, type CognitiveEdge } from './knowledge-graph.js';
import { transaction } from './transaction.js';
import { memoryActivation } from '../search/memory-activation.js';
import type { TrustTier } from '../security/memory-trust.js';

export interface MemoryRecord {
  trust_tier: TrustTier;
  page_id: string;
  data_source_id: string;
  title: string;
  scope: string;
  content_hash: string;
  last_edited_time: string;
  memory_tier: MemoryTier;
  epistemic_status: EpistemicStatus;
  importance: number;
  confidence: number;
  occurred_at: string;
  valid_from: string;
  valid_until: string | null;
  superseded_by_page_id: string | null;
  access_count: number;
  last_accessed_at: string | null;
}

export interface MemoryFilter {
  scope?: string;
  tiers?: readonly MemoryTier[];
  page_ids?: readonly string[];
  include_history?: boolean;
  as_of_iso?: string;
}

type BootstrapFilter = Pick<MemoryFilter, 'as_of_iso' | 'scope' | 'tiers'> & {
  includeGlobalScopes?: boolean;
};
export type BootstrapRow = Pick<
  MemoryRecord,
  'page_id' | 'title' | 'scope' | 'memory_tier' | 'trust_tier'
>;

function bootstrapWhere(filter: BootstrapFilter) {
  if (!filter.includeGlobalScopes) return memoryWhere(filter);
  const { scope, ...visibility } = filter;
  const where = memoryWhere(visibility);
  // Select from sources once, even when the requested scope is itself a global alias.
  return {
    sql: where.sql + " AND s.scope IN ('','global',?)",
    params: [...where.params, scope ?? null],
  };
}

// Passed explicitly by reminder validation, never read from public recall filters.
type ControlVisibility = 'hide-trigger-controls' | 'include-trigger-controls';

const metadata = [
  'memory_tier',
  'epistemic_status',
  'importance',
  'confidence',
  'occurred_at',
  'valid_from',
  'valid_until',
  'superseded_by_page_id',
] as const;
const visible =
  " FROM sources s JOIN active_data_sources d USING(data_source_id) WHERE s.status='active' ";
const recentTiers = "s.memory_tier IN ('episodic','procedural')";
const columns = [
  'trust_tier',
  'page_id',
  'data_source_id',
  'title',
  'scope',
  'content_hash',
  'last_edited_time',
  ...metadata,
  'access_count',
  'last_accessed_at',
]
  .map((k) => 's.' + k)
  .join(',');

function instant(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('Memory timestamp must be an ISO date or instant');
  return new Date(ms).toISOString();
}

/** Callers supply the active registry join and the physically active sources alias s. */
export function memoryWhere(
  filter: MemoryFilter,
  nowIso = new Date().toISOString(),
  controls: ControlVisibility = 'hide-trigger-controls',
): { sql: string; params: SQLInputValue[] } {
  const at = instant(filter.as_of_iso ?? nowIso);
  const pendingControl =
    controls === 'hide-trigger-controls'
      ? ' OR EXISTS (SELECT 1 FROM prospective_arming a WHERE a.child_id=o.operation_id)'
      : '';
  const conditions = [
    "s.epistemic_status<>'archived'",
    's.valid_from<=?',
    `NOT EXISTS (SELECT 1 FROM write_operations w JOIN memory_operations o ON o.create_id=w.operation_id
      WHERE w.target_page_id=s.page_id AND w.action='create' AND w.state IN ('pending','completed')
      AND (o.state IN ('pending','review')${pendingControl}))`,
  ];
  if (controls === 'hide-trigger-controls')
    conditions.push(
      'NOT EXISTS (SELECT 1 FROM prospective_memories p WHERE p.control_page_id=s.page_id)',
      'NOT EXISTS (SELECT 1 FROM prospective_control_pages marker WHERE marker.page_id=s.page_id)',
    );
  const params: SQLInputValue[] = [at];
  if (!filter.include_history) {
    conditions.push(
      '(s.valid_until IS NULL OR s.valid_until>?)',
      "(s.epistemic_status<>'superseded' OR s.valid_until IS NOT NULL)",
    );
    params.push(at);
  }
  if (filter.scope !== undefined) {
    conditions.push('s.scope=?');
    params.push(filter.scope);
  }
  if (filter.tiers !== undefined) {
    conditions.push('s.memory_tier IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(filter.tiers));
  }
  if (filter.page_ids !== undefined) {
    conditions.push('s.page_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(filter.page_ids.map(normalizeId)));
  }
  return { sql: ' AND ' + conditions.join(' AND '), params };
}

export function migrateMemory(db: DatabaseSync) {
  db.exec(`ALTER TABLE sources ADD COLUMN memory_tier TEXT NOT NULL DEFAULT 'semantic' CHECK(memory_tier IN ('core','episodic','semantic','procedural'));
    ALTER TABLE sources ADD COLUMN epistemic_status TEXT NOT NULL DEFAULT 'fact' CHECK(epistemic_status IN ('fact','preference','hypothesis','episode','superseded','archived'));
    ALTER TABLE sources ADD COLUMN importance REAL NOT NULL DEFAULT 0.5 CHECK(importance BETWEEN 0 AND 1);
    ALTER TABLE sources ADD COLUMN confidence REAL NOT NULL DEFAULT 0.8 CHECK(confidence BETWEEN 0 AND 1);
    ALTER TABLE sources ADD COLUMN occurred_at TEXT NOT NULL DEFAULT '';
    ALTER TABLE sources ADD COLUMN valid_from TEXT NOT NULL DEFAULT '';
    ALTER TABLE sources ADD COLUMN valid_until TEXT;
    ALTER TABLE sources ADD COLUMN superseded_by_page_id TEXT;
    ALTER TABLE sources ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0 CHECK(access_count>=0);
    ALTER TABLE sources ADD COLUMN last_accessed_at TEXT;
    ALTER TABLE knowledge_edges RENAME TO knowledge_edges_v6;
    DROP INDEX edges_from; DROP INDEX edges_to; DROP INDEX edges_by_block;`);
  db.exec(edgeSchema(true));
  db.exec(`INSERT INTO knowledge_edges SELECT * FROM knowledge_edges_v6;
    DROP TABLE knowledge_edges_v6;
    CREATE UNIQUE INDEX memory_successor ON knowledge_edges(to_page_id) WHERE edge_type='supersedes';
    CREATE INDEX memory_scope_tier ON sources(scope,memory_tier,valid_from) WHERE status='active';
    CREATE INDEX memory_bootstrap_scope ON sources(scope,data_source_id) WHERE status='active' AND ${recentTiers.replace('s.', '')};
    CREATE INDEX memory_superseded_by ON sources(superseded_by_page_id) WHERE superseded_by_page_id IS NOT NULL;
    CREATE INDEX memory_create_receipt ON write_operations(target_page_id) WHERE action='create' AND target_page_id IS NOT NULL;`);
  const store = new MemoryStore(db);
  for (const row of db
    .prepare('SELECT page_id,kind,last_edited_time,synced_at,raw_properties_json FROM sources')
    .iterate()) {
    const props = readMemoryProperties(JSON.parse(String(row.raw_properties_json)));
    store.syncSource(
      String(row.page_id),
      row.kind as Kind,
      String(row.last_edited_time),
      String(row.synced_at),
      props,
    );
  }
}

export class MemoryStore {
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {
    db.function(
      'memory_activation',
      { deterministic: true, directOnly: true },
      (at, event, last, count, importance, halfLife) =>
        memoryActivation(
          Number(at),
          String(event),
          last === null ? null : String(last),
          Number(count),
          Number(importance),
          Number(halfLife),
        ),
    );
  }
  private stmt(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  /** Lifecycle and consolidation call these inside their own synchronous receipt transactions. */
  private write<T>(fn: () => T): T {
    if (!this.db.isTransaction) return transaction(this.db, fn);
    this.db.exec('SAVEPOINT cognitive_memory_write');
    try {
      const result = fn();
      this.db.exec('RELEASE cognitive_memory_write');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO cognitive_memory_write; RELEASE cognitive_memory_write');
      throw error;
    }
  }
  get(id: string): MemoryRecord | null {
    return (
      (this.stmt('SELECT ' + columns + visible + 'AND s.page_id=?').get(
        normalizeId(id),
      ) as unknown as MemoryRecord | undefined) ?? null
    );
  }
  /** Only materialize core summaries that could fit. Keep the total for fair budget allocation. */
  bootstrapCore(filter: BootstrapFilter, limit: number) {
    const rows = [...this.bootstrapCoreRows(filter, limit)];
    return { rows, total: rows[0]?.total ?? 0 };
  }
  bootstrapCoreRows(filter: BootstrapFilter, limit = -1) {
    const where = bootstrapWhere({ ...filter, tiers: ['core'] });
    return this.stmt(
      'SELECT s.page_id,s.title,s.scope,s.memory_tier,s.trust_tier,count(*) OVER () AS total ' +
        visible +
        where.sql +
        ' ORDER BY s.importance DESC,s.page_id LIMIT ?',
    ).iterate(...where.params, limit) as unknown as Iterable<BootstrapRow & { total: number }>;
  }

  bootstrapRecent(
    filter: BootstrapFilter & { as_of_iso: string },
    limit: number,
    halfLives: Record<'episodic' | 'procedural', number>,
  ) {
    return [...this.bootstrapRecentRows(filter, halfLives, limit)];
  }

  bootstrapRecentRows(
    filter: BootstrapFilter & { as_of_iso: string },
    halfLives: Record<'episodic' | 'procedural', number>,
    limit = -1,
  ) {
    const where = bootstrapWhere(filter);
    // Enumerate eligible pages in table order within the selected scope. The
    // temporal index orders by validity start and causes scattered page reads.
    return this.stmt(
      `SELECT s.page_id,s.title,s.scope,s.memory_tier,s.trust_tier FROM sources s INDEXED BY memory_bootstrap_scope
       JOIN active_data_sources d USING(data_source_id) WHERE s.status='active' AND ${recentTiers}` +
        where.sql +
        `
      ORDER BY 0.2*s.importance + 0.15*memory_activation(?,s.occurred_at,s.last_accessed_at,s.access_count,s.importance,
        CASE s.memory_tier WHEN 'episodic' THEN ? ELSE ? END) DESC,s.occurred_at DESC,s.page_id LIMIT ?`,
    ).iterate(
      ...where.params,
      Date.parse(filter.as_of_iso),
      halfLives.episodic,
      halfLives.procedural,
      limit,
    ) as unknown as Iterable<BootstrapRow>;
  }

  list(
    filter: MemoryFilter = {},
    controls: ControlVisibility = 'hide-trigger-controls',
  ): MemoryRecord[] {
    const at = filter.as_of_iso ?? new Date().toISOString();
    const where = memoryWhere(filter, at, controls);
    // A matched predecessor may refer to a replacement outside the requested historical window,
    // tier, or registry. Row-ID pagination does not change the visibility of that replacement.
    const { page_ids: _ids, ...visibility } = filter;
    const successor = memoryWhere(visibility, at, controls);
    const safeColumns = columns.replace(
      's.superseded_by_page_id',
      `CASE WHEN EXISTS(
      SELECT 1 FROM sources successor JOIN active_data_sources allowed USING (data_source_id)
      WHERE successor.page_id=s.superseded_by_page_id AND successor.scope=s.scope
      AND successor.status='active' ${successor.sql.replaceAll('s.', 'successor.')}
    ) THEN s.superseded_by_page_id END AS superseded_by_page_id`,
    );
    return this.stmt('SELECT ' + safeColumns + visible + where.sql + ' ORDER BY s.page_id').all(
      ...successor.params,
      ...where.params,
    ) as unknown as MemoryRecord[];
  }
  /** Applies observed Notion fields inside its page transaction, leaving local counters alone. */
  syncSource(
    id: string,
    kind: Kind,
    time: string,
    synced: string,
    fields: MemoryFields,
    created?: string,
    cleared: readonly ('memory_tier' | 'epistemic_status' | 'occurred_at' | 'valid_from')[] = [],
  ) {
    const row = this.stmt(
      'SELECT valid_from,occurred_at,memory_tier,epistemic_status FROM sources WHERE page_id=?',
    ).get(id)!;
    const first = !row.valid_from;
    const changes: MemoryFields = {};
    if (first || cleared.length) {
      const capture = this.stmt(
        `SELECT 1 FROM write_operations WHERE target_page_id=? AND action='create' AND state='completed'
        AND json_extract(result_json,'$.capture_tier')='episodic' LIMIT 1`,
      ).get(id);
      const defaultTier = capture || kind === 'media' ? 'episodic' : 'semantic';
      const tier =
        fields.memory_tier ??
        (first || cleared.includes('memory_tier') ? defaultTier : (row.memory_tier as MemoryTier));
      // Preserve the original event/creation date across refreshes and delayed imports.
      const observed =
        fields.occurred_at ??
        [created, time, synced].find((value) => value && Number.isFinite(Date.parse(value))) ??
        '1970-01-01T00:00:00.000Z';
      if (first || cleared.includes('memory_tier')) changes.memory_tier = tier;
      if (first || cleared.includes('epistemic_status'))
        changes.epistemic_status =
          tier === 'episodic' ? 'episode' : kind === 'inference' ? 'hypothesis' : 'fact';
      if (first || cleared.includes('occurred_at')) changes.occurred_at = observed;
      if (first || cleared.includes('valid_from'))
        changes.valid_from = fields.occurred_at ?? changes.occurred_at ?? String(row.occurred_at);
    }
    for (const k of metadata)
      if (fields[k] !== undefined) Object.assign(changes, { [k]: fields[k] });
    const closed = this.stmt(
      "SELECT from_page_id FROM knowledge_edges WHERE to_page_id=? AND edge_type='supersedes'",
    ).get(id);
    if (closed) {
      // Immutable lineage survives optional fields missing or cleared on a later Notion sync.
      changes.epistemic_status =
        (fields.epistemic_status ?? row.epistemic_status) === 'archived'
          ? 'archived'
          : 'superseded';
      changes.superseded_by_page_id = String(closed.from_page_id);
      delete changes.valid_until;
    } else if (changes.superseded_by_page_id || changes.epistemic_status === 'superseded') {
      changes.epistemic_status = 'superseded';
      if (!changes.valid_until) {
        const saved = this.stmt('SELECT valid_until FROM sources WHERE page_id=?').get(
          id,
        )?.valid_until;
        changes.valid_until = String(saved ?? (Number.isFinite(Date.parse(time)) ? time : synced));
      }
    }
    this.updateFields(id, changes);
    // Either side of a relation may be synced first. Materialize only same-scope, known successors.
    this.stmt(
      `INSERT OR IGNORE INTO knowledge_edges(edge_id,from_page_id,to_page_id,edge_type)
      SELECT 'supersedes:'||new.page_id||':'||old.page_id,new.page_id,old.page_id,'supersedes'
      FROM sources old JOIN sources new ON new.page_id=old.superseded_by_page_id AND old.scope=new.scope
      WHERE (old.page_id=? OR old.superseded_by_page_id=?) AND old.page_id<>new.page_id`,
    ).run(id, id);
  }

  /** Called in the same transaction as confirming the quick capture receipt. */
  captureDefaults(id: string) {
    const row = this.stmt('SELECT raw_properties_json FROM sources WHERE page_id=?').get(id);
    if (!row) return; // A later snapshot finds the persisted receipt in syncSource.
    const props = readMemoryProperties(JSON.parse(String(row.raw_properties_json)));
    if (props.memory_tier === undefined) {
      this.stmt(
        "UPDATE sources SET memory_tier='episodic' WHERE page_id=? AND superseded_by_page_id IS NULL",
      ).run(id);
    }
    if (props.epistemic_status === undefined) {
      this.stmt(
        "UPDATE sources SET epistemic_status='episode' WHERE page_id=? AND superseded_by_page_id IS NULL AND epistemic_status NOT IN ('archived','superseded')",
      ).run(id);
    }
  }
  private updateFields(id: string, fields: MemoryFields) {
    const keys = metadata.filter((key) => fields[key] !== undefined);
    if (!keys.length) return;
    const values = keys.map((key) => {
      const value = fields[key]!;
      if (typeof value === 'string') {
        if (key === 'valid_from' || key === 'valid_until' || key === 'occurred_at')
          return instant(value);
        if (key === 'superseded_by_page_id') return normalizeId(value);
      }
      return value;
    });
    this.stmt('UPDATE sources SET ' + keys.map((k) => k + '=?').join(',') + ' WHERE page_id=?').run(
      ...values,
      id,
    );
  }
  patch(id: string, fields: MemoryFields): void {
    this.write(() => {
      const record = this.get(id);
      if (!record) throw new Error('Memory is outside the active registry');
      if (
        record.superseded_by_page_id &&
        ((fields.superseded_by_page_id !== undefined &&
          fields.superseded_by_page_id !== record.superseded_by_page_id) ||
          (fields.epistemic_status !== undefined && fields.epistemic_status !== 'superseded') ||
          (fields.valid_until !== undefined && fields.valid_until !== record.valid_until))
      )
        throw new Error('Superseded memory lineage is immutable');
      this.updateFields(record.page_id, fields);
    });
  }
  supersede(oldId: string, newId: string, from: string): void {
    this.write(() => {
      const old = this.get(oldId),
        next = this.get(newId),
        at = instant(from);
      if (!old || !next || old.page_id === next.page_id || old.scope !== next.scope)
        throw new Error('Supersession requires two visible memories in the same scope');
      if (
        next.epistemic_status === 'superseded' ||
        next.epistemic_status === 'archived' ||
        next.superseded_by_page_id
      )
        throw new Error('Replacement is no longer active');
      // A partial Notion schema can expose the successor relation before its intended local
      // cutoff. Only the pending operation that created this successor may finalize that cutoff.
      const provisional =
        old.superseded_by_page_id === next.page_id &&
        old.valid_until !== at &&
        this.stmt(
          `SELECT 1 FROM memory_operations o JOIN write_operations w ON w.operation_id=o.create_id
         WHERE o.state='pending' AND o.action='SUPERSEDE' AND o.target_page_id=?
           AND w.target_page_id=? AND w.state='completed'`,
        ).get(old.page_id, next.page_id);
      if (
        old.superseded_by_page_id &&
        (old.superseded_by_page_id !== next.page_id || (old.valid_until !== at && !provisional))
      )
        throw new Error('The predecessor has already been superseded');
      if (old.epistemic_status === 'archived' || old.valid_from > at)
        throw new Error('Invalid supersession interval');
      this.updateFields(next.page_id, { valid_from: at });
      this.updateFields(old.page_id, {
        epistemic_status: 'superseded',
        valid_until: at,
        superseded_by_page_id: next.page_id,
      });
      this.insertLink(next.page_id, old.page_id, 'supersedes', null);
    });
  }
  private insertLink(from: string, to: string, type: CognitiveEdge, snippet: string | null) {
    const id =
      type === 'supersedes' ? 'supersedes:' + from + ':' + to : canonicalHash([from, to, type]);
    this.stmt(
      `INSERT INTO knowledge_edges(edge_id,from_page_id,to_page_id,edge_type,snippet)
      VALUES(?,?,?,?,?) ON CONFLICT(edge_id) DO UPDATE SET snippet=excluded.snippet
      WHERE excluded.snippet IS NOT NULL AND snippet IS NOT excluded.snippet`,
    ).run(id, from, to, type, snippet);
  }
  link(
    fromId: string,
    toId: string,
    type: Exclude<CognitiveEdge, 'supersedes'>,
    snippet?: string,
  ): void {
    this.write(() => {
      const from = this.get(fromId),
        to = this.get(toId);
      if (!from || !to || from.page_id === to.page_id || from.scope !== to.scope)
        throw new Error('Cognitive link requires distinct visible pages in the same scope');
      this.insertLink(from.page_id, to.page_id, type, snippet ?? null);
    });
  }
  reinforce(
    entries: readonly { page_id: string; scope: string; count: number; at: string }[],
  ): void {
    if (!entries.length) return;
    this.write(() => {
      for (const entry of entries) {
        if (!Number.isSafeInteger(entry.count) || entry.count < 1)
          throw new Error('Invalid recall reinforcement count');
        const at = instant(entry.at);
        this.stmt(
          `UPDATE sources SET access_count=access_count+?,
          last_accessed_at=max(coalesce(last_accessed_at,''),?)
          WHERE page_id=? AND scope=? AND status='active' AND epistemic_status<>'archived'
          AND data_source_id IN (SELECT data_source_id FROM active_data_sources)`,
        ).run(entry.count, at, normalizeId(entry.page_id), entry.scope);
      }
    });
  }
}
