import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DefinitiveWriteError, OperationConflictError } from '../domain/types.js';
import { memoryWhere } from './memory-store.js';
import { matchExpression, searchable, tokenize } from './segmenter.js';
import { decodeVector } from '../search/vector-store.js';
import { dotProduct } from '../search/packed-vectors.js';
import { transaction } from './transaction.js';

const untrustedPage = `EXISTS (SELECT 1 FROM sources WHERE page_id IN (NEW.page_id,NEW.control_page_id)
  AND trust_tier='external_untrusted')`;

export const controlMarker = 'Notion Agent Memory / prospective control v1 / ';
const markerId = `substr(NEW.plain_text,${controlMarker.length + 1},36)`;
const validMarker = `NEW.block_type='callout' AND NEW.parent_block_id IS NULL AND NEW.position=0
  AND substr(NEW.plain_text,1,${controlMarker.length})='${controlMarker}'
  AND ${markerId} GLOB '????????-????-????-????-????????????'
  AND length(replace(${markerId},'-',''))=32 AND replace(${markerId},'-','') NOT GLOB '*[^a-f0-9]*'
  AND substr(NEW.plain_text,${controlMarker.length + 37},2)='. '`;

export const prospectiveSchema = `
  CREATE TABLE prospective_control_pages (
    page_id TEXT PRIMARY KEY REFERENCES sources(page_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TRIGGER prospective_control_insert AFTER INSERT ON blocks WHEN ${validMarker} BEGIN
    INSERT INTO prospective_control_pages(page_id) VALUES(NEW.page_id) ON CONFLICT DO NOTHING;
  END;
  CREATE TRIGGER prospective_control_update AFTER UPDATE OF block_type,parent_block_id,position,plain_text,page_id
    ON blocks WHEN ${validMarker} BEGIN
    INSERT INTO prospective_control_pages(page_id) VALUES(NEW.page_id) ON CONFLICT DO NOTHING;
  END;
  CREATE TABLE prospective_arming (
    trigger_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, child_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL
  ) STRICT;
  CREATE TABLE prospective_memories (
    trigger_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
    page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
    control_page_id TEXT NOT NULL UNIQUE REFERENCES sources(page_id) ON DELETE CASCADE,
    scope TEXT NOT NULL, control_hash TEXT NOT NULL,
    trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('semantic_context','time_window')),
    condition_text TEXT NOT NULL, condition_tokens TEXT NOT NULL,
    condition_embedding_f32 BLOB, embedding_profile TEXT, embedding_hash TEXT,
    similarity_threshold REAL NOT NULL DEFAULT 0.78 CHECK(similarity_threshold BETWEEN 0 AND 1),
    trigger_after_iso TEXT, action_payload TEXT NOT NULL CHECK(json_valid(action_payload)),
    status TEXT NOT NULL DEFAULT 'armed' CHECK(status IN ('armed','fired','dismissed')),
    max_fires INTEGER NOT NULL DEFAULT 1 CHECK(max_fires>=0),
    fired_count INTEGER NOT NULL DEFAULT 0 CHECK(fired_count>=0), last_fired_at TEXT,
    CHECK(max_fires=0 OR fired_count<=max_fires),
    CHECK(trigger_kind<>'time_window' OR trigger_after_iso IS NOT NULL),
    CHECK((condition_embedding_f32 IS NULL)=(embedding_profile IS NULL)),
    CHECK((condition_embedding_f32 IS NULL)=(embedding_hash IS NULL)),
    CHECK(embedding_hash IS NULL OR (length(embedding_hash)=64 AND embedding_hash NOT GLOB '*[^a-f0-9]*')),
    CHECK(condition_embedding_f32 IS NULL OR
      (length(condition_embedding_f32) BETWEEN 4 AND 262144 AND length(condition_embedding_f32)%4=0))
  ) STRICT;
  CREATE INDEX prospective_armed ON prospective_memories(scope,trigger_kind,trigger_after_iso) WHERE status='armed';
  CREATE INDEX prospective_anchor ON prospective_memories(page_id);
  CREATE TRIGGER prospective_cancel_block_delete AFTER DELETE ON blocks
    WHEN OLD.parent_block_id IS NULL AND OLD.position=0 AND OLD.block_type='callout' BEGIN
    UPDATE prospective_memories SET status='dismissed' WHERE control_page_id=OLD.page_id AND status='armed';
  END;
  CREATE TRIGGER prospective_cancel_block_update AFTER UPDATE OF page_id,parent_block_id,position,block_type,plain_text ON blocks
    WHEN OLD.parent_block_id IS NULL AND OLD.position=0 AND OLD.block_type='callout'
      AND (OLD.page_id,OLD.parent_block_id,OLD.position,OLD.block_type,OLD.plain_text)
        IS NOT (NEW.page_id,NEW.parent_block_id,NEW.position,NEW.block_type,NEW.plain_text) BEGIN
    UPDATE prospective_memories SET status='dismissed' WHERE control_page_id=OLD.page_id AND status='armed';
  END;
  CREATE VIRTUAL TABLE prospective_fts USING fts5(condition_tokens,content='prospective_memories',content_rowid='rowid');
  CREATE TRIGGER prospective_index_insert AFTER INSERT ON prospective_memories BEGIN
    INSERT INTO prospective_fts(rowid,condition_tokens) VALUES(NEW.rowid,NEW.condition_tokens);
  END;
  CREATE TRIGGER prospective_index_delete AFTER DELETE ON prospective_memories BEGIN
    INSERT INTO prospective_fts(prospective_fts,rowid,condition_tokens) VALUES('delete',OLD.rowid,OLD.condition_tokens);
  END;
  CREATE TRIGGER prospective_index_update AFTER UPDATE OF condition_tokens ON prospective_memories BEGIN
    INSERT INTO prospective_fts(prospective_fts,rowid,condition_tokens) VALUES('delete',OLD.rowid,OLD.condition_tokens);
    INSERT INTO prospective_fts(rowid,condition_tokens) VALUES(NEW.rowid,NEW.condition_tokens);
  END;
  CREATE TRIGGER prospective_trusted_source BEFORE INSERT ON prospective_memories WHEN ${untrustedPage}
    BEGIN SELECT RAISE(ABORT,'Untrusted source cannot arm a reminder'); END;
  CREATE TRIGGER prospective_trusted_update BEFORE UPDATE OF page_id,control_page_id,status ON prospective_memories
    WHEN NEW.status='armed' AND ${untrustedPage}
    BEGIN SELECT RAISE(ABORT,'Untrusted source cannot arm a reminder'); END;
  CREATE TRIGGER prospective_cancel_page AFTER UPDATE OF status,scope,data_source_id,trust_tier,content_hash,epistemic_status ON sources
    WHEN OLD.status<>NEW.status OR OLD.scope<>NEW.scope OR OLD.data_source_id<>NEW.data_source_id
      OR OLD.trust_tier<>NEW.trust_tier OR OLD.content_hash<>NEW.content_hash OR OLD.epistemic_status<>NEW.epistemic_status
    BEGIN
      UPDATE prospective_memories SET status='dismissed' WHERE status='armed'
        AND (page_id=NEW.page_id OR control_page_id=NEW.page_id) AND
          (NEW.status<>'active' OR scope<>NEW.scope OR OLD.data_source_id<>NEW.data_source_id
           OR NEW.trust_tier='external_untrusted' OR NEW.epistemic_status='archived'
           OR (control_page_id=NEW.page_id AND control_hash<>NEW.content_hash));
    END;
`;

export type TriggerKind = 'semantic_context' | 'time_window';
type TriggerStatus = 'armed' | 'fired' | 'dismissed';

export interface TriggerReceipt {
  trigger_id: string;
  page_id: string;
  control_page_id: string;
  status: TriggerStatus;
}
export interface TriggeredAlert extends TriggerReceipt {
  trigger_kind: TriggerKind;
  action_payload: unknown;
  matched_by: 'time' | 'lexical' | 'cosine';
  similarity: number | null;
  fired_count: number;
}
interface Signal extends TriggerReceipt {
  trigger_kind: TriggerKind;
  condition_text: string;
  embedding_hash: string | null;
  condition_tokens: string;
  condition_embedding_f32: Uint8Array | null;
  similarity_threshold: number;
  bm25: number | null;
  last_fired_at: string | null;
}
interface Rule extends Omit<TriggerReceipt, 'status'> {
  request_hash: string;
  scope: string;
  control_hash: string;
  trigger_kind: TriggerKind;
  condition_text: string;
  vector: Uint8Array | null;
  embedding_profile: string | null;
  similarity_threshold: number;
  trigger_after_iso: string | null;
  action_json: string;
  max_fires: number;
}

const sourceJoin = ` JOIN sources s ON s.page_id=p.page_id JOIN active_data_sources sd ON sd.data_source_id=s.data_source_id
  JOIN sources c ON c.page_id=p.control_page_id JOIN active_data_sources cd ON cd.data_source_id=c.data_source_id`;
const visible = ` s.status='active' AND c.status='active' AND s.scope=p.scope AND c.scope=p.scope
  AND s.trust_tier<>'external_untrusted' AND c.trust_tier<>'external_untrusted'`;

function eligibility(scope: string, now: string) {
  const filter = memoryWhere({}, now, 'include-trigger-controls');
  return {
    sql:
      visible +
      " AND p.scope=? AND p.status='armed' AND c.content_hash=p.control_hash AND (p.trigger_after_iso IS NULL OR p.trigger_after_iso<=?)" +
      filter.sql +
      filter.sql.replaceAll('s.', 'c.'),
    params: [scope, now, ...filter.params, ...filter.params],
  };
}

// BM25 identifies and orders lexical candidates. Use a bounded overlap coefficient
// for the caller's [0,1] threshold; absolute FTS5 ranks depend on corpus size.
const stop = new Set(
  'a an and as at by for from i if in is it of on or the to we when with'.split(' '),
);
function terms(text: string) {
  return new Set(tokenize(text).filter((t) => !stop.has(t)));
}
function overlap(query: Set<string>, condition: string) {
  const words = terms(condition);
  let shared = 0;
  for (const w of words) if (query.has(w)) shared++;
  if (!shared || (shared === 1 && words.size > 1)) return 0;
  return shared / Math.min(query.size, words.size);
}

function vectorHash(profile: string, condition: string, bytes: Uint8Array) {
  return createHash('sha256')
    .update(JSON.stringify([profile, condition]))
    .update(bytes)
    .digest('hex');
}

function cosineMatch(row: Signal, profile: string | null, query: Float32Array | null) {
  const bytes = row.condition_embedding_f32;
  if (
    !profile ||
    !query ||
    !bytes ||
    bytes.byteLength !== query.byteLength ||
    row.embedding_hash !== vectorHash(profile, row.condition_text, bytes)
  )
    return -Infinity;
  const vector = decodeVector(bytes);
  const squaredNorm = dotProduct(vector, 0, vector);
  if (!(Math.abs(squaredNorm - 1) <= 1e-5)) return -Infinity;
  return Math.max(-1, Math.min(1, dotProduct(vector, 0, query)));
}

export class ProspectiveStore {
  constructor(private readonly db: DatabaseSync) {}

  controlMatches(page: string, text: string) {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM blocks WHERE page_id=? AND parent_block_id IS NULL
      AND block_type='callout' AND plain_text=? AND (SELECT count(*) FROM blocks WHERE page_id=?)=1`,
        )
        .get(page, text, page) !== undefined
    );
  }

  receipt(id: string, hash: string): TriggerReceipt | null {
    const exists = this.db
      .prepare('SELECT request_hash FROM prospective_memories WHERE trigger_id=?')
      .get(id);
    if (!exists) return null;
    const row = this.db
      .prepare(
        `SELECT p.trigger_id,p.page_id,p.control_page_id,p.status FROM prospective_memories p ${sourceJoin}
      WHERE p.trigger_id=? AND ${visible}`,
      )
      .get(id);
    if (!row) throw new DefinitiveWriteError('Reminder is outside the active scope');
    if (exists.request_hash !== hash)
      throw new OperationConflictError('operation_id already belongs to a different reminder');
    return row as unknown as TriggerReceipt;
  }

  reserve(id: string, hash: string, scope: string, child: string, check: () => void) {
    return transaction(this.db, () => {
      const complete = this.receipt(id, hash);
      if (complete) return complete;
      check();
      const prior = this.db.prepare('SELECT * FROM prospective_arming WHERE trigger_id=?').get(id);
      if (prior && (prior.request_hash !== hash || prior.scope !== scope))
        throw new OperationConflictError('operation_id already belongs to a different reminder');
      if (!prior)
        this.db
          .prepare(
            'INSERT INTO prospective_arming(trigger_id,request_hash,scope,child_id) VALUES(?,?,?,?)',
          )
          .run(id, hash, scope, child);
      return null;
    });
  }

  insert(rule: Rule, check: () => void): TriggerReceipt {
    return transaction(this.db, () => {
      const prior = this.receipt(rule.trigger_id, rule.request_hash);
      if (prior) return prior;
      check();
      this.db
        .prepare(
          `INSERT INTO prospective_memories(trigger_id,request_hash,page_id,control_page_id,
        scope,control_hash,trigger_kind,condition_text,condition_tokens,condition_embedding_f32,embedding_profile,
        embedding_hash,similarity_threshold,trigger_after_iso,action_payload,max_fires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          rule.trigger_id,
          rule.request_hash,
          rule.page_id,
          rule.control_page_id,
          rule.scope,
          rule.control_hash,
          rule.trigger_kind,
          rule.condition_text,
          searchable(rule.condition_text),
          rule.vector,
          rule.embedding_profile,
          rule.embedding_profile && rule.vector
            ? vectorHash(rule.embedding_profile, rule.condition_text, rule.vector)
            : null,
          rule.similarity_threshold,
          rule.trigger_after_iso,
          rule.action_json,
          rule.max_fires,
        );
      this.db.prepare('DELETE FROM prospective_arming WHERE trigger_id=?').run(rule.trigger_id);
      return {
        trigger_id: rule.trigger_id,
        page_id: rule.page_id,
        control_page_id: rule.control_page_id,
        status: 'armed',
      };
    });
  }

  needsQueryVector(scope: string, now: string, profile: string): boolean {
    const filter = eligibility(scope, now);
    return !!this.db
      .prepare(
        `SELECT 1 FROM prospective_memories p ${sourceJoin} WHERE ${filter.sql}
      AND p.condition_text<>'' AND p.embedding_profile=? LIMIT 1`,
      )
      .get(...filter.params, profile);
  }

  consume(
    scope: string,
    now: string,
    query: string,
    vector: Float32Array | null,
    profile: string | null,
    maxBytes: number,
  ): TriggeredAlert[] {
    if (maxBytes <= 2) return [];
    const work = () => {
      const filter = eligibility(scope, now);
      const expression = matchExpression(query);
      const lexical = expression
        ? 'SELECT rowid,rank AS bm25 FROM prospective_fts WHERE prospective_fts MATCH ?'
        : 'SELECT NULL AS rowid,NULL AS bm25 WHERE 0';
      const keyword = terms(query);
      const candidates: { row: Signal; match: TriggeredAlert['matched_by']; score: number }[] = [];
      const params: SQLInputValue[] = [
        ...(expression ? [expression] : []),
        profile,
        ...filter.params,
      ];
      const iter = this.db
        .prepare(
          `WITH lexical AS MATERIALIZED (${lexical})
        SELECT p.trigger_id,p.page_id,p.control_page_id,p.trigger_kind,p.condition_text,p.condition_tokens,p.similarity_threshold,p.embedding_hash,
          CASE WHEN p.embedding_profile=? THEN p.condition_embedding_f32 END AS condition_embedding_f32,
          m.bm25,p.last_fired_at FROM prospective_memories p ${sourceJoin} LEFT JOIN lexical m ON m.rowid=p.rowid
          WHERE ${filter.sql} AND (p.condition_text='' OR p.embedding_profile=? OR m.rowid IS NOT NULL)`,
        )
        .iterate(...params, profile);
      for (const raw of iter) {
        const row = raw as unknown as Signal;
        let score = 1,
          match: TriggeredAlert['matched_by'] = 'time';
        if (row.condition_text) {
          const lexicalScore =
            row.bm25 === null ? -Infinity : overlap(keyword, row.condition_tokens) || -Infinity;
          const cosine = cosineMatch(row, profile, vector);
          score = Math.max(cosine, lexicalScore);
          if (!Number.isFinite(score) || score < row.similarity_threshold) continue;
          match = cosine >= lexicalScore ? 'cosine' : 'lexical';
        }
        // Keep only lightweight selection data beyond this row of the SQLite cursor.
        row.condition_embedding_f32 = null;
        row.condition_text = '';
        row.condition_tokens = '';
        candidates.push({ row, score, match });
      }
      candidates.sort(
        (a, b) =>
          (a.row.last_fired_at ?? '').localeCompare(b.row.last_fired_at ?? '') ||
          b.score - a.score ||
          (a.row.bm25 ?? 0) - (b.row.bm25 ?? 0) ||
          a.row.trigger_id.localeCompare(b.row.trigger_id),
      );
      const payload = this.db.prepare(
        'SELECT action_payload,fired_count,max_fires FROM prospective_memories WHERE trigger_id=?',
      );
      const mark = this.db.prepare(
        "UPDATE prospective_memories SET fired_count=fired_count+1,last_fired_at=?,status=? WHERE trigger_id=? AND status='armed'",
      );
      const alerts: TriggeredAlert[] = [];
      let used = 2;
      for (const { row, score, match } of candidates) {
        const current = payload.get(row.trigger_id)!;
        const count = Number(current.fired_count) + 1;
        const status =
          current.max_fires !== 0 && count >= Number(current.max_fires) ? 'fired' : 'armed';
        const alert: TriggeredAlert = {
          trigger_id: row.trigger_id,
          page_id: row.page_id,
          control_page_id: row.control_page_id,
          trigger_kind: row.trigger_kind,
          action_payload: JSON.parse(String(current.action_payload)),
          matched_by: match,
          similarity: match === 'time' ? null : score,
          fired_count: count,
          status,
        };
        const size = Buffer.byteLength(JSON.stringify(alert)) + (alerts.length ? 1 : 0);
        if (used + size > maxBytes) continue;
        mark.run(now, status, row.trigger_id);
        used += size;
        alerts.push(alert);
        if (alerts.length === 16) break;
      }
      return alerts;
    };
    return this.db.isTransaction ? work() : transaction(this.db, work);
  }
}
