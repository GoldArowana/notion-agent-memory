import { randomUUID } from 'node:crypto';
import { endianness } from 'node:os';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { transaction } from '../storage/transaction.js';
import { isCurrentChunk } from '../storage/content-chunks.js';
import { hasEmbeddingText } from './embedding-text.js';
import { allocatePackedVectors, dotProduct } from './packed-vectors.js';

export const vectorSchema = `
  CREATE TABLE chunk_embeddings(
    chunk_id TEXT PRIMARY KEY REFERENCES content_chunks(chunk_id) ON DELETE CASCADE,
    content_hash TEXT NOT NULL CHECK(length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
    model TEXT NOT NULL, profile TEXT NOT NULL, dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 65536),
    vector_f32 BLOB NOT NULL CHECK(length(vector_f32)=4*dimensions), updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX embeddings_space ON chunk_embeddings(model,profile,dimensions);
  CREATE TRIGGER invalidate_chunk_embedding AFTER UPDATE OF content_hash ON content_chunks
    WHEN OLD.content_hash<>NEW.content_hash BEGIN DELETE FROM chunk_embeddings WHERE chunk_id=OLD.chunk_id; END;
`;

/** Keep the durable matrix stamp in the same transaction as the rows that can change it. */
export function migrateVectorCacheVersion(db: DatabaseSync): void {
  db.exec("INSERT INTO sync_state(key,value) VALUES('vector_cache_version','0')");
  const bump =
    "UPDATE sync_state SET value=CAST(value AS INTEGER)+1 WHERE key='vector_cache_version'";
  const embedded = 'FROM content_chunks u JOIN chunk_embeddings e ON e.chunk_id=u.chunk_id';
  const pageHasVectors = `EXISTS(SELECT 1 ${embedded} WHERE u.page_id=NEW.page_id)`;
  const registryHasVectors = (row: 'NEW' | 'OLD') =>
    `EXISTS(SELECT 1 ${embedded} JOIN sources s ON s.page_id=u.page_id WHERE s.data_source_id=${row}.data_source_id)`;
  const extractionHasVectors = (row: 'NEW' | 'OLD') =>
    `EXISTS(SELECT 1 ${embedded} JOIN media_assets m ON m.asset_id=u.asset_id WHERE m.blob_sha256=${row}.blob_sha256)`;
  const watch = (name: string, event: string, when = '') => {
    db.exec(`CREATE TRIGGER vector_cache_${name} AFTER ${event} ${when ? 'WHEN ' + when : ''}
      BEGIN ${bump}; END`);
  };
  watch('embedding_insert', 'INSERT ON chunk_embeddings');
  watch('embedding_delete', 'DELETE ON chunk_embeddings');
  const columns = 'chunk_id,content_hash,model,profile,dimensions,vector_f32';
  const changed = (fields: string) =>
    fields
      .split(',')
      .map((f) => `OLD.${f} IS NOT NEW.${f}`)
      .join(' OR ');
  watch('embedding_update', `UPDATE OF ${columns} ON chunk_embeddings`, changed(columns));

  // FK cascades already invalidate embeddings when a chunk, page, block or media binding is removed.
  // Relevance filters (tiers, scope, tags, etc.) are computed afresh by the caller on each query.
  watch(
    'chunk_update',
    'UPDATE OF page_id,asset_id,content_text ON content_chunks',
    `(${changed('page_id,asset_id')} OR (OLD.content_text IS NOT NEW.content_text AND
      (${hasEmbeddingText('OLD.content_text')}) IS NOT (${hasEmbeddingText('NEW.content_text')})))
      AND EXISTS(SELECT 1 FROM chunk_embeddings WHERE chunk_id=NEW.chunk_id)`,
  );
  watch(
    'page_update',
    'UPDATE OF data_source_id,status ON sources',
    `(${changed('data_source_id,status')}) AND ${pageHasVectors}`,
  );
  watch('registry_insert', 'INSERT ON data_sources', registryHasVectors('NEW'));
  watch('registry_delete', 'DELETE ON data_sources', registryHasVectors('OLD'));
  watch(
    'registry_update',
    'UPDATE OF data_source_id,enabled ON data_sources',
    `(${changed('data_source_id,enabled')}) AND (${registryHasVectors('NEW')} OR ${registryHasVectors('OLD')})`,
  );
  watch(
    'asset_update',
    'UPDATE OF blob_sha256,ai_revision ON media_assets',
    `(${changed('blob_sha256,ai_revision')}) AND EXISTS(SELECT 1 ${embedded} WHERE u.asset_id=NEW.asset_id)`,
  );
  watch('extraction_insert', 'INSERT ON blob_ai_extractions', extractionHasVectors('NEW'));
  watch('extraction_delete', 'DELETE ON blob_ai_extractions', extractionHasVectors('OLD'));
  watch(
    'extraction_update',
    'UPDATE OF blob_sha256,revision ON blob_ai_extractions',
    `(${changed('blob_sha256,revision')}) AND (${extractionHasVectors('NEW')} OR ${extractionHasVectors('OLD')})`,
  );
}

export interface EmbeddingChunk {
  chunk_id: string;
  page_id: string;
  content_hash: string;
  content_text: string;
}
interface Scope {
  page_id?: string;
  data_source_id?: string;
}
interface VectorHit {
  chunk_id: string;
  chunk_content_hash: string;
  similarity: number;
}
interface Matrix extends ReturnType<typeof allocatePackedVectors> {
  version: string;
  sourceScope: string;
  dimensions: number;
  ids: string[];
  hashes: string[];
}

const le = endianness() === 'LE';
const cacheBytes = 256 * 1024 * 1024;
const visibleFrom = `FROM content_chunks u JOIN sources s ON s.page_id=u.page_id
  JOIN active_data_sources d ON d.data_source_id=s.data_source_id`;
const visible = `s.status='active' AND ${hasEmbeddingText('u.content_text')} AND ${isCurrentChunk}`;
const matching = `e.chunk_id=u.chunk_id AND e.content_hash=u.content_hash AND e.model=? AND e.profile=?`;
function selected(scope: Scope, params: SQLInputValue[]) {
  let where = '';
  if (scope.page_id !== undefined) {
    where += ' AND u.page_id=?';
    params.push(scope.page_id);
  }
  if (scope.data_source_id !== undefined) {
    where += ' AND s.data_source_id=?';
    params.push(scope.data_source_id);
  }
  return where;
}
function validDimensions(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 65536) throw new Error('Invalid embedding dimensions');
}
/** Scale first so very small or large finite inputs cannot overflow the squared norm. */
export function normalizeVector(input: ArrayLike<number>) {
  const n = input.length;
  validDimensions(n);
  let largest = 0;
  for (let i = 0; i < n; i++) {
    const x = input[i]!;
    if (!Number.isFinite(x)) throw new Error('Embedding contains a non-finite value');
    largest = Math.max(largest, Math.abs(x));
  }
  if (largest === 0) throw new Error('A zero embedding has no cosine similarity');
  let squares = 0;
  for (let i = 0; i < n; i++) {
    const scaled = input[i]! / largest;
    squares += scaled * scaled;
  }
  const norm = Math.sqrt(squares);
  const value = new Float32Array(n);
  for (let i = 0; i < n; i++) value[i] = input[i]! / largest / norm;
  return value;
}
export function encodeVector(vector: Float32Array) {
  const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return le ? bytes : bytes.swap32();
}
export function decodeVector(bytes: Uint8Array) {
  if (le && bytes.byteOffset % 4 === 0)
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const result = new Float32Array(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < result.length; i++) result[i] = view.getFloat32(i * 4, true);
  return result;
}

/** One SQLite cache holds one active embedding space; each connection pins its generation. */
export class VectorStore {
  private config:
    | {
        model: string;
        dimensions: number | undefined;
        profile: string;
        spaceKey: string;
        generation: string;
      }
    | undefined;
  private matrix: Matrix | undefined;
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {}
  private stmt(sql: string) {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  activate(model: string, dimensions?: number, profile = ''): boolean {
    if (!model.trim()) throw new Error('An embedding model is required');
    if (dimensions !== undefined) validDimensions(dimensions);
    const key = JSON.stringify([model, dimensions ?? null, profile]);
    const state = transaction(this.db, () => {
      const select = this.stmt('SELECT value FROM sync_state WHERE key=?');
      const changed = select.get('embedding_profile')?.value !== key;
      const generation = changed ? randomUUID() : String(select.get('embedding_generation')!.value);
      if (changed) {
        const set = this.stmt(
          'INSERT INTO sync_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        );
        set.run('embedding_profile', key);
        set.run('embedding_generation', generation);
      }
      return { changed, generation };
    });
    this.config = {
      model,
      dimensions,
      profile,
      spaceKey: JSON.stringify([dimensions ?? null, profile]),
      generation: state.generation,
    };
    this.matrix = undefined;
    return state.changed;
  }
  isActive(model: string, dimensions?: number, profile?: string): boolean {
    const c = this.config;
    return (
      !!c &&
      c.model === model &&
      c.dimensions === dimensions &&
      (profile === undefined || profile === c.profile) &&
      this.stmt("SELECT value FROM sync_state WHERE key='embedding_generation'").get()?.value ===
        c.generation
    );
  }
  private space(model: string, dimensions: number | undefined, params: SQLInputValue[]) {
    params.push(model, this.config?.spaceKey ?? '');
    if (dimensions === undefined) return matching;
    params.push(dimensions);
    return matching + ' AND e.dimensions=?';
  }
  coverage(model: string | null, dimensions?: number, scope: Scope = {}, profile?: string) {
    return transaction(
      this.db,
      () => {
        const params: SQLInputValue[] = [];
        const active = model !== null && this.isActive(model, dimensions, profile);
        const clause = this.space(model ?? '', dimensions, params);
        const row = this.stmt(
          `SELECT count(*) AS total,count(e.chunk_id) AS embedded ${visibleFrom}
        LEFT JOIN chunk_embeddings e ON ${clause} WHERE ${visible}${selected(scope, params)}`,
        ).get(...params)!;
        const embeddedChunks = active ? Number(row.embedded) : 0;
        return {
          totalChunks: Number(row.total),
          embeddedChunks,
          embeddingModel: model,
          hybridSearchReady: embeddedChunks > 0,
        };
      },
      'read',
    );
  }
  hasCurrent(model: string, dimensions?: number) {
    return transaction(
      this.db,
      () => {
        if (!this.isActive(model, dimensions)) return false;
        const params: SQLInputValue[] = [];
        return !!this.stmt(
          `SELECT 1 ${visibleFrom} JOIN chunk_embeddings e ON ${this.space(model, dimensions, params)}
        WHERE ${visible} LIMIT 1`,
        ).get(...params);
      },
      'read',
    );
  }
  pendingPages(model: string, dimensions?: number, scope: Scope = {}): string[] {
    return transaction(
      this.db,
      () => {
        if (!this.isActive(model, dimensions)) return [];
        const params: SQLInputValue[] = [];
        const exists = this.space(model, dimensions, params);
        const rows = this.stmt(
          `SELECT DISTINCT u.page_id ${visibleFrom} LEFT JOIN chunk_embeddings e ON ${exists}
        WHERE e.chunk_id IS NULL AND ${visible}${selected(scope, params)} ORDER BY u.page_id`,
        ).all(...params);
        return rows.map((row) => String(row.page_id));
      },
      'read',
    );
  }
  pending(pageId: string, model: string, dimensions?: number, limit = 64): EmbeddingChunk[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 64)
      throw new Error('Embedding batch size must be between 1 and 64');
    return transaction(
      this.db,
      () => {
        if (!this.isActive(model, dimensions)) return [];
        const params: SQLInputValue[] = [];
        const exists = this.space(model, dimensions, params);
        const rows = this.stmt(
          `SELECT u.chunk_id,u.page_id,u.content_hash,u.content_text ${visibleFrom}
        LEFT JOIN chunk_embeddings e ON ${exists}
        WHERE e.chunk_id IS NULL AND u.page_id=? AND ${visible} ORDER BY u.chunk_id LIMIT ?`,
        ).iterate(...params, pageId, limit);
        const batch: EmbeddingChunk[] = [];
        let bytes = 0;
        for (const row of rows) {
          const item = row as unknown as EmbeddingChunk;
          const size = Buffer.byteLength(item.content_text);
          if (batch.length && bytes + size > 2 * 1024 * 1024) break;
          batch.push(item);
          bytes += size;
        }
        return batch;
      },
      'read',
    );
  }
  save(
    model: string,
    chunks: readonly EmbeddingChunk[],
    vectors: readonly ArrayLike<number>[],
    dimensions?: number,
  ) {
    if (chunks.length !== vectors.length)
      throw new Error('Embedding batch result count differs from input count');
    if (!chunks.length) return 0;
    const n = dimensions ?? vectors[0]!.length;
    const bytes = vectors.map((raw) => {
      if (raw.length !== n) throw new Error('Embedding dimension mismatch');
      return encodeVector(normalizeVector(raw));
    });
    return transaction(this.db, () => {
      if (!this.isActive(model, dimensions)) return 0;
      const profile = this.config!.spaceKey;
      if (dimensions === undefined) {
        const first = this.stmt(
          'SELECT dimensions FROM chunk_embeddings WHERE model=? AND profile=? LIMIT 1',
        ).get(model, profile);
        if (first && first.dimensions !== n)
          throw new Error(
            'Embedding provider changed its native dimensions; select a new model or configure dimensions',
          );
      }
      const save = this
        .stmt(`INSERT INTO chunk_embeddings(chunk_id,content_hash,model,profile,dimensions,vector_f32,updated_at)
        SELECT u.chunk_id,u.content_hash,?,?,?,?,? ${visibleFrom}
        WHERE u.chunk_id=? AND u.page_id=? AND u.content_hash=? AND ${visible}
        ON CONFLICT(chunk_id) DO UPDATE SET content_hash=excluded.content_hash,model=excluded.model,
        profile=excluded.profile,dimensions=excluded.dimensions,vector_f32=excluded.vector_f32,updated_at=excluded.updated_at
        WHERE (chunk_embeddings.content_hash,chunk_embeddings.model,chunk_embeddings.profile,chunk_embeddings.dimensions)
         IS NOT (excluded.content_hash,excluded.model,excluded.profile,excluded.dimensions)`);
      let changed = 0;
      const now = new Date().toISOString();
      for (const [i, chunk] of chunks.entries()) {
        changed += Number(
          save.run(
            model,
            profile,
            n,
            bytes[i]!,
            now,
            chunk.chunk_id,
            chunk.page_id,
            chunk.content_hash,
          ).changes,
        );
      }
      return changed;
    });
  }

  /** Revalidate a small in-flight provider batch without fetching its (possibly large) text. */
  areCurrent(chunks: readonly EmbeddingChunk[]): boolean {
    return transaction(
      this.db,
      () => {
        const current = this.stmt(`SELECT 1 ${visibleFrom}
        WHERE u.chunk_id=? AND u.page_id=? AND u.content_hash=? AND ${visible}`);
        return chunks.every(
          (chunk) => !!current.get(chunk.chunk_id, chunk.page_id, chunk.content_hash),
        );
      },
      'read',
    );
  }

  nearest(
    model: string,
    query: ArrayLike<number>,
    limit: number,
    eligible?: ReadonlySet<string>,
  ): VectorHit[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || eligible?.size === 0) return [];
    const q = normalizeVector(query);
    const callerTransaction = this.db.isTransaction;
    const scan = () => {
      if (!this.isActive(model, this.config?.dimensions)) return [];
      if (this.config!.dimensions !== undefined && q.length !== this.config!.dimensions)
        throw new Error('Query embedding dimension mismatch');
      const version = this.stmt(
        `SELECT value, (SELECT json_group_array(data_source_id ORDER BY data_source_id)
           FROM temp.connection_source_ids) AS source_scope FROM sync_state WHERE key='vector_cache_version'`,
      ).get()!;
      let matrix = this.matrix;
      // The persistent generation and the connection's exact allowlist share the data snapshot.
      const reuse =
        matrix &&
        matrix.dimensions === q.length &&
        matrix.version === version.value &&
        matrix.sourceScope === version.source_scope;
      const best: VectorHit[] = [];
      const admit = (id: string, hash: string, score: number) => {
        score = Math.min(1, Math.max(-1, score));
        const last = best[best.length - 1];
        if (
          best.length === limit &&
          (score < last!.similarity || (score === last!.similarity && id >= last!.chunk_id))
        )
          return;
        let pos = best.length;
        while (
          pos &&
          (score > best[pos - 1]!.similarity ||
            (score === best[pos - 1]!.similarity && id < best[pos - 1]!.chunk_id))
        )
          pos--;
        best.splice(pos, 0, { chunk_id: id, chunk_content_hash: hash, similarity: score });
        if (best.length > limit) best.pop();
      };
      if (!reuse) {
        if (!callerTransaction) this.matrix = undefined;
        const params: SQLInputValue[] = [];
        const sql = ` ${visibleFrom} JOIN chunk_embeddings e ON ${this.space(model, q.length, params)} WHERE ${visible}`;
        const size = Number(this.stmt('SELECT count(*) AS n' + sql).get(...params)!.n);
        matrix =
          size * q.length * 4 <= cacheBytes
            ? {
                ...allocatePackedVectors(size, q.length, cacheBytes),
                dimensions: q.length,
                ids: [],
                hashes: [],
                version: String(version.value),
                sourceScope: String(version.source_scope),
              }
            : undefined;
        for (const row of this.stmt('SELECT e.chunk_id,e.content_hash,e.vector_f32' + sql).iterate(
          ...params,
        )) {
          const id = String(row.chunk_id),
            hash = String(row.content_hash),
            v = decodeVector(row.vector_f32 as Uint8Array);
          if (matrix) {
            matrix.values.set(v, matrix.ids.length * matrix.stride);
            matrix.ids.push(id);
            matrix.hashes.push(hash);
          } else if (!eligible || eligible.has(id)) admit(id, hash, dotProduct(v, 0, q));
        }
        // A caller's savepoint can roll back and later reuse the same integer generation.
        if (!callerTransaction) this.matrix = matrix;
      }
      if (matrix) {
        const scores =
          !eligible || eligible.size > matrix.ids.length / 2 ? matrix.scores?.(q) : undefined;
        for (let i = 0; i < matrix.ids.length; i++) {
          const id = matrix.ids[i]!;
          if (!eligible || eligible.has(id))
            admit(
              id,
              matrix.hashes[i]!,
              scores?.[i] ?? dotProduct(matrix.values, i * matrix.stride, q),
            );
        }
      }
      return best;
    };
    return callerTransaction ? scan() : transaction(this.db, scan, 'read');
  }
}
