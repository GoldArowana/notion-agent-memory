import type { DatabaseSync, SQLInputValue, StatementSync, SQLOutputValue } from 'node:sqlite';
import { formatTimeRange } from '../ai/segments.js';
import { fullChunkText, isCurrentChunk, isExternalMediaChunk } from './content-chunks.js';
import { memoryWhere, type MemoryFilter } from './memory-store.js';
import { PprGraph } from '../search/ppr-graph.js';
import { transaction } from './transaction.js';
import { normalizeId, type Kind, type Modality, type SearchInput } from '../domain/types.js';
import {
  literalIdentifier,
  matchExpression,
  matchedExcerpt,
  searchable,
  tokenize,
} from './segmenter.js';

/** Add heading postings without changing the IDs used by the existing content/FTS rows. */
export function migrateRetrieval(db: DatabaseSync) {
  db.exec(`
    DROP TRIGGER chunk_index_insert; DROP TRIGGER chunk_index_delete; DROP TRIGGER chunk_index_update;
    DROP TABLE chunks_fts;
    ALTER TABLE search_chunks ADD COLUMN heading TEXT NOT NULL DEFAULT '';
    CREATE VIRTUAL TABLE chunks_fts USING fts5(page_id UNINDEXED,block_id UNINDEXED,title,tags,content,heading,
      content='search_chunks',content_rowid='rowid',tokenize='unicode61');
  `);
  const write = db.prepare('UPDATE search_chunks SET heading=? WHERE chunk_id=?');
  for (const row of db
    .prepare("SELECT chunk_id,heading_path FROM content_chunks WHERE heading_path<>'[]'")
    .iterate()) {
    write.run(
      searchable((JSON.parse(String(row.heading_path)) as string[]).join(' ')),
      row.chunk_id!,
    );
  }
  db.exec(`
    INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');
    CREATE TRIGGER chunk_index_insert AFTER INSERT ON search_chunks BEGIN
      INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content,heading)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content,new.heading);
    END;
    CREATE TRIGGER chunk_index_delete AFTER DELETE ON search_chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content,heading)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content,old.heading);
    END;
    CREATE TRIGGER chunk_index_update AFTER UPDATE ON search_chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content,heading)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content,old.heading);
      INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content,heading)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content,new.heading);
    END;
  `);
}

const active = `JOIN sources s ON s.page_id=u.page_id AND s.status='active'
  JOIN active_data_sources d ON d.data_source_id=s.data_source_id`;

function dateBound(value: string, upper: boolean) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (
    !day &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  )
    throw new Error('Search date_range requires ISO dates or timestamps with a time zone');
  const date = value.slice(0, 10);
  const midnight = new Date(date + 'T00:00:00.000Z');
  const ms = Date.parse(day ? date + (upper ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : value);
  if (
    !Number.isFinite(ms) ||
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== date
  )
    throw new Error('Invalid search date_range');
  return new Date(ms).toISOString();
}

/** Internal query restriction. Existing kb_search requests use the original projections. */
export type RetrievalInput = SearchInput & { memory?: MemoryFilter; memoryNow?: () => string };

function filters(input: RetrievalInput) {
  const conditions: string[] = [],
    params: SQLInputValue[] = [];
  for (const [column, value] of [
    ['scope', input.scope],
    ['kind', input.kind],
    ['data_source_id', input.data_source_id],
  ] as const)
    if (value !== undefined) {
      conditions.push('s.' + column + '=?');
      params.push(column === 'data_source_id' ? normalizeId(value) : value);
    }
  if (input.tags?.length) {
    conditions.push(
      'NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (SELECT 1 FROM json_each(s.tags_json) t WHERE t.value=wanted.value))',
    );
    params.push(JSON.stringify(input.tags));
  }
  if (input.modality !== undefined) {
    conditions.push(
      'EXISTS (SELECT 1 FROM media_assets m WHERE m.page_id=u.page_id AND (u.block_id IS NULL OR m.block_id=u.block_id) AND m.modality=?)',
    );
    params.push(input.modality);
  }
  if (input.date_range) {
    const from =
      input.date_range.from === undefined ? undefined : dateBound(input.date_range.from, false);
    const to = input.date_range.to === undefined ? undefined : dateBound(input.date_range.to, true);
    if ((!from && !to) || (from && to && from > to))
      throw new Error('Invalid search date_range bounds');
    if (from) {
      conditions.push('julianday(s.last_edited_time)>=julianday(?)');
      params.push(from);
    }
    if (to) {
      conditions.push('julianday(s.last_edited_time)<=julianday(?)');
      params.push(to);
    }
  }
  const memory = input.memory && memoryWhere(input.memory, input.memoryNow?.());
  return {
    sql: conditions.map((condition) => ' AND ' + condition).join('') + (memory?.sql ?? ''),
    params: memory ? [...params, ...memory.params] : params,
  };
}

// Text passages use the actual siblings of the citing block. A timed or paged
// passage takes its immediate neighbors from that same media binding.
function adjacent(before: boolean) {
  const direction = before ? '<' : '>',
    order = before ? 'DESC' : 'ASC',
    slice = before ? '-240' : '1,240';
  return `CASE WHEN u.asset_id IS NOT NULL THEN (
    SELECT substr(n.content_text,${slice}) FROM content_chunks n WHERE n.asset_id=u.asset_id AND n.chunk_kind=u.chunk_kind
    AND n.chunk_index=u.chunk_index${before ? '-1' : '+1'}
  ) ELSE (
    SELECT substr(n.plain_text,${slice}) FROM blocks n WHERE n.page_id=b.page_id AND n.parent_block_id IS b.parent_block_id
    AND n.position${direction}b.position ORDER BY n.position ${order},n.block_id LIMIT 1
  ) END`;
}
const fields = `u.page_id,u.block_id,b.block_type,m.modality,s.data_source_id,s.title,s.tags_json,s.kind,s.scope,s.content_hash,s.last_edited_time,
    u.chunk_id,u.chunk_index,u.chunk_kind,u.content_hash AS chunk_content_hash,u.asset_id,${isExternalMediaChunk} AS external_media,
    u.heading_path,u.start_ms,u.end_ms,u.speaker,u.page_number,u.content_text AS excerpt,
    ${adjacent(true)} AS context_before,${adjacent(false)} AS context_after`;
const metadata = `${active} LEFT JOIN blocks b ON b.block_id=u.block_id LEFT JOIN media_assets m ON m.block_id=u.block_id`;
type Row = Record<string, SQLOutputValue>;
function hit(row: Row, terms: readonly string[]) {
  const page_id = String(row.page_id),
    block_id = row.block_id === null ? null : String(row.block_id);
  const url =
    'https://www.notion.so/' +
    page_id.replaceAll('-', '') +
    (block_id ? '#' + block_id.replaceAll('-', '') : '');
  return {
    page_id,
    block_id,
    url,
    score: -Number(row.rank) || 0,
    data_source_id: String(row.data_source_id),
    block_type: row.block_type === null ? null : String(row.block_type),
    modality: row.modality as Modality | null,
    content_hash: String(row.content_hash),
    chunk_id: String(row.chunk_id),
    chunk_index: Number(row.chunk_index),
    chunk_kind: String(row.chunk_kind),
    chunk_content_hash: String(row.chunk_content_hash),
    asset_id: row.asset_id === null ? null : String(row.asset_id),
    external_media: !!row.external_media,
    start_ms: row.start_ms === null ? null : Number(row.start_ms),
    end_ms: row.end_ms === null ? null : Number(row.end_ms),
    time_range:
      row.start_ms === null ? null : formatTimeRange(Number(row.start_ms), Number(row.end_ms)),
    page_number: row.page_number === null ? null : Number(row.page_number),
    speaker: row.speaker === null ? null : String(row.speaker),
    last_edited_time: String(row.last_edited_time),
    title: String(row.title),
    heading_path: JSON.parse(String(row.heading_path)) as string[],
    kind: row.kind as Kind,
    scope: String(row.scope),
    tags: JSON.parse(String(row.tags_json)) as string[],
    excerpt: matchedExcerpt(String(row.excerpt), terms),
    context_before: row.context_before === null ? null : String(row.context_before),
    context_after: row.context_after === null ? null : String(row.context_after),
  };
}
export type SearchHit = ReturnType<typeof hit>;

export interface ExpansionRow {
  trust_tier: import('../security/memory-trust.js').TrustTier;
  page_id: string;
  page_hash: string;
  page_edited: string;
  sync_revision: number;
  chunk_id: string;
  block_id: string | null;
  kind: string;
  chunk_hash: string;
  title: string;
  heading_path: string;
  speaker: string | null;
  text: string;
  text_length: number;
  asset_id: string | null;
  modality: string | null;
  hosting_type: string | null;
  blob_sha256: string | null;
  binding_version: string | null;
  ai_revision: number | null;
  start_ms: number | null;
  end_ms: number | null;
  page_number: number | null;
}

export class RetrievalStore {
  readonly ppr: PprGraph;
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {
    this.ppr = new PprGraph(db);
    // SQLite tokenization ignores punctuation. Resolve literal identifiers against
    // native text before the recall cutoff, even when many candidates share postings.
    let previous: string | undefined, pattern: RegExp | undefined;
    db.function('kb_has_identifier', { deterministic: true }, (query, text) => {
      if (query !== previous) {
        previous = String(query);
        pattern = literalIdentifier(previous);
      }
      return pattern?.test(String(text)) ? 1 : 0;
    });
  }
  private stmt(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  /** Keep citation text, permission checks and memory metadata in one SQLite read snapshot. */
  withSnapshot<T>(read: () => T, mode: 'read' | 'write' = 'read'): T {
    return transaction(this.db, read, mode);
  }

  /** Read original native fragments or extraction passages; apply memory authorization before pagination. */
  expansionRows(
    input: {
      pageId?: string;
      chunkIds?: readonly string[];
      limit: number;
      offset: number;
      textOffset: number;
      textLimit: number;
    },
    memory: MemoryFilter,
  ): ExpansionRow[] {
    const filter = memoryWhere(memory);
    const from = input.chunkIds
      ? 'json_each(?) ids JOIN content_chunks u ON u.chunk_id=ids.value'
      : 'content_chunks u';
    return this.stmt(
      `SELECT u.page_id,s.trust_tier,s.sync_revision,s.content_hash AS page_hash,s.last_edited_time AS page_edited,
      u.chunk_id,u.block_id,u.chunk_kind AS kind,u.content_hash AS chunk_hash,s.title,u.heading_path,u.speaker,
      substr(${fullChunkText},?,?) AS text,length(${fullChunkText}) AS text_length,m.asset_id,m.modality,m.hosting_type,
      m.blob_sha256,m.binding_version,m.ai_revision,u.start_ms,u.end_ms,u.page_number FROM ${from} ${metadata}
      WHERE ${isCurrentChunk} AND (u.asset_id IS NULL OR u.asset_id=m.asset_id)
        AND (m.page_id IS NULL OR m.page_id=u.page_id) ${filter.sql}${input.pageId ? ' AND u.page_id=?' : ''}
      ORDER BY ${input.chunkIds ? 'ids.key' : 'u.block_id IS NOT NULL,u.rowid'} LIMIT ? OFFSET ?`,
    ).all(
      input.textOffset + 1,
      input.textLimit,
      ...(input.chunkIds ? [JSON.stringify(input.chunkIds)] : []),
      ...filter.params,
      ...(input.pageId ? [input.pageId] : []),
      input.limit,
      input.offset,
    ) as unknown as ExpansionRow[];
  }
  lexical(input: RetrievalInput, limit: number): SearchHit[] {
    const filter = filters(input);
    const expression = matchExpression(input.query);
    if (!expression) return [];
    const query = input.query.trim();
    const identifier = literalIdentifier(query);
    const weight = identifier
      ? `*(1+kb_has_identifier(?,u.content_text||char(10)||u.heading_path||char(10)||
      CASE WHEN u.block_id IS NULL THEN s.tags_json ELSE '' END))`
      : '';
    const rows = this.stmt(
      `SELECT ${fields},bm25(chunks_fts,0,0,12,3,1,6)${weight} AS rank
      FROM chunks_fts JOIN search_chunks c ON c.rowid=chunks_fts.rowid JOIN content_chunks u ON u.chunk_id=c.chunk_id
      ${metadata} WHERE chunks_fts MATCH ? AND ${isCurrentChunk}${filter.sql}
      ORDER BY rank,u.page_id,u.block_id,u.chunk_kind,u.chunk_index LIMIT ?`,
    ).all(
      ...(identifier ? [query] : []),
      expression,
      ...filter.params,
      Math.max(1, Math.min(250, limit)),
    );
    const terms = tokenize(input.query);
    return rows.map((row) => hit(row, terms));
  }
  hydrate(
    chunkIds: readonly string[],
    input: RetrievalInput,
    withText: true,
  ): (SearchHit & { rerank_text: string })[];
  hydrate(chunkIds: readonly string[], input: RetrievalInput): SearchHit[];
  hydrate(chunkIds: readonly string[], input: RetrievalInput, withText = false) {
    if (!chunkIds.length) return [];
    const filter = filters(input);
    const rows = this.stmt(
      `SELECT ${fields},0 AS rank FROM json_each(?) ids
      JOIN content_chunks u ON u.chunk_id=ids.value ${metadata}
      WHERE ${isCurrentChunk}${filter.sql} ORDER BY ids.key`,
    ).all(JSON.stringify(chunkIds), ...filter.params);
    const terms = tokenize(input.query);
    return rows.map((row) =>
      withText
        ? { ...hit(row, terms), rerank_text: matchedExcerpt(String(row.excerpt), terms, 8000) }
        : hit(row, terms),
    );
  }
  /** The vector matrix already enforces visibility; an allowlist is needed only for extra search filters. */
  hasEligibleChunk(input: RetrievalInput): boolean {
    const filter = filters(input);
    return (
      !filter.sql ||
      !!this.stmt(
        `SELECT 1 FROM content_chunks u ${active} WHERE ${isCurrentChunk}${filter.sql} LIMIT 1`,
      ).get(...filter.params)
    );
  }
  allowedChunkIds(input: RetrievalInput): ReadonlySet<string> | undefined {
    const filter = filters(input);
    if (!filter.sql) return undefined;
    const rows = this.stmt(
      `SELECT u.chunk_id FROM content_chunks u ${active} WHERE ${isCurrentChunk}${filter.sql}`,
    ).iterate(...filter.params);
    return new Set(Array.from(rows, (r) => String(r.chunk_id)));
  }
  /** Reopen a representative citation when a query reaches a page through a belief lineage. */
  representativeHits(pageIds: readonly string[], input: RetrievalInput): SearchHit[] {
    if (!pageIds.length) return [];
    const filter = filters(input);
    const rows = this.stmt(
      `SELECT (SELECT u.chunk_id FROM content_chunks u
      ${metadata} WHERE u.page_id=ids.value AND ${isCurrentChunk}${filter.sql}
      ORDER BY u.block_id IS NULL,u.asset_id IS NULL,b.position,u.chunk_index,u.chunk_id LIMIT 1) AS id
      FROM json_each(?) ids`,
    ).all(...filter.params, JSON.stringify(pageIds));
    return this.hydrate(
      rows.flatMap((row) => (row.id ? [String(row.id)] : [])),
      input,
    );
  }
  /** Walk supersession in both directions but never traverse a hidden or future page. */
  memoryLineage(seeds: readonly string[], filter: MemoryFilter) {
    if (!seeds.length) return [];
    const where = memoryWhere({ ...filter, include_history: true });
    const rows = this.stmt(
      `WITH RECURSIVE
      visible(id,scope) AS (SELECT s.page_id,s.scope FROM sources s JOIN active_data_sources d USING(data_source_id)
        WHERE s.status='active'${where.sql}),
      chain(id) AS (
        SELECT id FROM visible WHERE id IN (SELECT value FROM json_each(?))
        UNION SELECT member.id FROM chain JOIN visible origin ON origin.id=chain.id JOIN knowledge_edges e
          ON e.edge_type='supersedes' AND (e.from_page_id=chain.id OR e.to_page_id=chain.id)
          JOIN visible member ON member.id=CASE WHEN e.from_page_id=chain.id THEN e.to_page_id ELSE e.from_page_id END
            AND member.scope=origin.scope
        LIMIT 513)
      SELECT DISTINCT e.from_page_id,e.to_page_id FROM knowledge_edges e
        JOIN chain a ON a.id=e.from_page_id JOIN visible origin ON origin.id=a.id JOIN visible b ON b.id=e.to_page_id AND b.scope=origin.scope
        WHERE e.edge_type='supersedes' ORDER BY e.from_page_id,e.to_page_id LIMIT 257`,
    ).all(...where.params, JSON.stringify(seeds));
    return rows.map((row) => ({
      from_page_id: String(row.from_page_id),
      to_page_id: String(row.to_page_id),
      edge_type: 'supersedes' as const,
    }));
  }
  /** Bounded samples across chunk types give page comparison access to media as well as native text. */
  pageSamples(
    pageId: string,
    limit = 8,
    scope: Pick<SearchInput, 'scope' | 'data_source_id'> = {},
  ): string[] {
    const filter = filters({ query: '', ...scope });
    const rows = this.stmt(
      `SELECT substr(u.content_text,1,1200) AS sample
      FROM content_chunks u ${active} LEFT JOIN blocks b ON b.block_id=u.block_id
      WHERE u.page_id=? AND u.content_text<>'' AND ${isCurrentChunk}${filter.sql}
      ORDER BY row_number() OVER (PARTITION BY u.chunk_kind ORDER BY u.block_id IS NOT NULL,b.position,u.block_id,u.chunk_index),
      u.block_id IS NOT NULL,u.asset_id IS NULL,b.position,u.block_id,u.chunk_index LIMIT ?`,
    ).all(normalizeId(pageId), ...filter.params, Math.min(32, Math.max(1, limit)));
    return rows.map((row) => String(row.sample));
  }
  graphSignals(candidates: readonly string[], seeds: readonly string[]) {
    const signals = new Map<string, { inbound: number; seedNeighbors: number }>();
    if (!candidates.length) return signals;
    const rows = this.stmt(
      `WITH candidates AS (SELECT value id FROM json_each(?)), seeds AS (SELECT value id FROM json_each(?)),
      incident(page,peer,incoming) AS (
        SELECT e.to_page_id,e.from_page_id,1 FROM knowledge_edges e JOIN candidates c ON c.id=e.to_page_id
        UNION ALL SELECT e.from_page_id,e.to_page_id,0 FROM knowledge_edges e JOIN candidates c ON c.id=e.from_page_id
      )
      SELECT i.page,count(DISTINCT CASE WHEN i.incoming THEN i.peer END) AS inbound,
      count(DISTINCT CASE WHEN i.peer IN (SELECT id FROM seeds) THEN i.peer END) AS proximity
      FROM incident i JOIN sources a ON a.page_id=i.page AND a.status='active' JOIN active_data_sources da ON da.data_source_id=a.data_source_id
      JOIN sources b ON b.page_id=i.peer AND b.status='active' JOIN active_data_sources dbb ON dbb.data_source_id=b.data_source_id
      WHERE i.page<>i.peer GROUP BY i.page`,
    ).all(JSON.stringify(candidates), JSON.stringify(seeds));
    for (const row of rows)
      signals.set(String(row.page), {
        inbound: Number(row.inbound),
        seedNeighbors: Number(row.proximity),
      });
    return signals;
  }
}
