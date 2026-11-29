import { createHash } from 'node:crypto';
import { cpus, platform, arch } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { VectorStore } from '../dist/search/vector-store.js';
import { initialize } from '../dist/storage/schema.js';
import { MemoryStore } from '../dist/storage/memory-store.js';
import { ensureSourceScope } from '../dist/storage/source-scope.js';

// Reproducible, generated vectors; times cover nearest() including visibility checks and top-10 ranking.
const count = 50_000;
const pageId = '00000000-0000-4000-8000-000000000001';
const dimensions = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [128, 384];
if (dimensions.some((d) => !Number.isSafeInteger(d) || d < 1 || d > 1536))
  throw new Error('Choose embedding dimensions from 1 to 1536');
console.log(
  `${process.version} on ${platform()} ${arch()}, ${cpus()[0].model}, ${count} chunks, top 10`,
);
for (const dimension of dimensions) {
  const db = new DatabaseSync(':memory:');
  try {
    initialize(db);
    ensureSourceScope(db);
    db.exec(`INSERT INTO data_sources(data_source_id,role) VALUES('benchmark','sources');
      INSERT INTO sources(page_id,data_source_id,title,kind,scope,tags_json,source_url,status,last_edited_time,content_hash,synced_at,raw_properties_json)
      VALUES('${pageId}','benchmark','Benchmark','note','','[]','','active','t','h','t','{}');`);
    const add =
      db.prepare(`INSERT INTO content_chunks(chunk_id,page_id,chunk_kind,chunk_index,heading_path,content_text,content_hash,token_estimate)
      VALUES(?,'${pageId}','text_block',?,'[]',?,?,1)`);
    const chunks = [];
    db.exec('BEGIN');
    for (let i = 0; i < count; i++) {
      const text = `Benchmark sample ${i}`;
      const id = String(i);
      const hash = createHash('sha256').update(text).digest('hex');
      add.run(id, i, text, hash);
      chunks.push({ chunk_id: id, page_id: pageId, content_hash: hash, content_text: text });
    }
    db.exec('COMMIT');
    let seed = 0x91314;
    const vector = () =>
      Float32Array.from({ length: dimension }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32 - 0.5;
      });
    const vectors = new VectorStore(db);
    vectors.activate('benchmark', dimension);
    for (let i = 0; i < count; i += 64) {
      const batch = chunks.slice(i, i + 64);
      vectors.save('benchmark', batch, batch.map(vector), dimension);
    }
    const queries = Array.from({ length: 31 }, vector);
    const search = (query) => {
      const start = performance.now();
      if (vectors.nearest('benchmark', query, 10).length !== 10)
        throw new Error('Incomplete vector recall');
      return performance.now() - start;
    };
    const cold = search(queries[0]);
    queries.slice(0, 8).forEach(search);
    const warm = queries.map(search).sort((a, b) => a - b);
    const memory = new MemoryStore(db);
    const reinforced = queries
      .map((query) => {
        memory.reinforce([{ page_id: pageId, scope: '', count: 1, at: new Date().toISOString() }]);
        return search(query);
      })
      .sort((a, b) => a - b);
    if (
      db.prepare('SELECT access_count FROM sources WHERE page_id=?').get(pageId).access_count !==
      queries.length
    )
      throw new Error('Missing recall reinforcement writes');
    console.log(
      `${dimension} dimensions: cold ${cold.toFixed(2)} ms, warm p50 ${warm[15].toFixed(2)} ms, p95 ${warm[29].toFixed(2)} ms; after reinforcement p50 ${reinforced[15].toFixed(2)} ms, p95 ${reinforced[29].toFixed(2)} ms (31 queries each)`,
    );
  } finally {
    db.close();
  }
}
