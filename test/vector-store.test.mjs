import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { VectorStore, normalizeVector } from '../dist/search/vector-store.js';
import { allocatePackedVectors, dotProduct } from '../dist/search/packed-vectors.js';
import { initialize } from '../dist/storage/schema.js';
import { ensureSourceScope } from '../dist/storage/source-scope.js';
import { MemoryStore } from '../dist/storage/memory-store.js';
import { restoreV6Schema } from './memory-migration-fixture.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
function open(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  initialize(db);
  ensureSourceScope(db);
  return { db, v: new VectorStore(db) };
}
function page(db, id, source) {
  db.prepare("INSERT OR IGNORE INTO data_sources(data_source_id,role) VALUES(?,'sources')").run(
    source,
  );
  db.prepare(
    `INSERT INTO sources(page_id,data_source_id,title,kind,scope,tags_json,source_url,status,last_edited_time,
    content_hash,synced_at,raw_properties_json) VALUES(?,?,'Title','note','','[]','','active','t','h','t','{}')`,
  ).run(id, source);
}
function chunk(db, id, text, page_id = 'p') {
  const content_hash = digest(text);
  db.prepare(
    `INSERT INTO content_chunks(chunk_id,page_id,chunk_kind,chunk_index,heading_path,content_text,content_hash,token_estimate)
    VALUES(?,?,'text_block',0,'[]',?,?,1)`,
  ).run(id, page_id, text, content_hash);
  return { chunk_id: id, page_id, content_text: text, content_hash };
}
function ids(hits) {
  return hits.map((hit) => hit.chunk_id);
}

test('vectors persist normalized float32 LE, rank signed cosine, and reject malformed batches atomically', (t) => {
  const { db, v } = open(t);
  page(db, 'p', 'ds');
  const rows = ['e', 'a', 'c', 'b', 'd'].map((id) => chunk(db, id, id));
  chunk(db, 'blank', '\u00a0 \r\n\t\u3000');
  assert.equal(v.activate('model', 2, 'server'), true);
  assert.deepEqual(v.pendingPages('model', 2), ['p']);
  assert.equal(v.coverage('model', 2).totalChunks, 5);
  assert.deepEqual(ids(v.pending('p', 'model', 2, 2)), ['a', 'b']);
  assert.equal(v.hasCurrent('model', 2), false);
  for (const invalid of [
    [0, 0],
    [Infinity, 0],
    [NaN, 1],
    [1, 2, 3],
  ]) {
    assert.throws(() => v.save('model', rows.slice(0, 2), [[1, 0], invalid], 2));
    assert.equal(v.coverage('model', 2).embeddedChunks, 0);
  }
  assert.throws(() => v.save('model', rows, [], 2), /count/);
  assert.equal(
    v.save(
      'model',
      rows,
      [
        [3, 4],
        [1, 0],
        [Number.MAX_VALUE, 0],
        [0, 1],
        [-1, 0],
      ],
      2,
    ),
    5,
  );
  assert.equal(
    v.save(
      'model',
      rows,
      [
        [3, 4],
        [1, 0],
        [Number.MAX_VALUE, 0],
        [0, 1],
        [-1, 0],
      ],
      2,
    ),
    0,
  );
  const bytes = Buffer.from(
    db.prepare("SELECT vector_f32 FROM chunk_embeddings WHERE chunk_id='e'").get().vector_f32,
  );
  assert.equal(bytes.readFloatLE(0), Math.fround(0.6));
  assert.equal(bytes.readFloatLE(4), Math.fround(0.8));
  assert.deepEqual(v.pendingPages('model', 2), []);
  assert.equal(v.hasCurrent('model', 2), true);
  const hits = v.nearest('model', [Number.MIN_VALUE, 0], 5);
  assert.deepEqual(ids(hits), ['a', 'c', 'e', 'b', 'd']);
  assert.equal(hits.at(-1).similarity, -1);
  assert.equal(hits[0].chunk_content_hash, digest('a'));
  assert.deepEqual(ids(v.nearest('model', [1, 0], 2, new Set(['a', 'c', 'b']))), ['a', 'c']);
  assert.deepEqual(ids(v.nearest('model', [0, 1], 3, new Set(['b', 'd']))), ['b', 'd']);
  assert.deepEqual(v.nearest('model', [0, 1], 2, new Set()), []);
  assert.throws(() => v.nearest('model', [1, 2, 3], 2), /dimension/i);
});

test('fenced writes and cached scans follow active sources, both SQLite connections, and deletions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-vector-'));
  const path = join(dir, 'store.db');
  // TestContext after hooks run in registration order, so close handles before removing the directory.
  const { db, v } = open(t, path);
  const { db: other } = open(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  page(db, 'p', 'left');
  page(db, 'q', 'right');
  const a = chunk(db, 'a', 'old');
  const b = chunk(db, 'b', 'private', 'q');
  v.activate('m', 2);
  assert.equal(
    v.save(
      'm',
      [a, b],
      [
        [1, 0],
        [1, 0],
      ],
      2,
    ),
    2,
  );
  assert.deepEqual(ids(v.nearest('m', [1, 0], 5)), ['a', 'b']);
  db.exec("INSERT INTO connection_source_ids VALUES('left')");
  assert.deepEqual(ids(v.nearest('m', [1, 0], 5)), ['a']);
  assert.equal(v.coverage('m', 2, { data_source_id: 'right' }).totalChunks, 0);
  assert.equal(v.save('m', [b], [[0, 1]], 2), 0);
  other
    .prepare('UPDATE content_chunks SET content_text=?,content_hash=? WHERE chunk_id=?')
    .run('new', digest('new'), 'a');
  assert.deepEqual(v.nearest('m', [1, 0], 5), []);
  assert.equal(v.save('m', [a], [[1, 0]], 2), 0);
  const current = v.pending('p', 'm', 2);
  assert.deepEqual(ids(current), ['a']);
  assert.equal(v.save('m', current, [[1, 0]], 2), 1);
  assert.equal(v.nearest('m', [1, 0], 5)[0].chunk_content_hash, digest('new'));
  other.exec("UPDATE sources SET status='archived' WHERE page_id='p'");
  assert.deepEqual(v.nearest('m', [1, 0], 5), []);
  assert.equal(v.coverage('m', 2).totalChunks, 0);
  other.exec("DELETE FROM sources WHERE page_id='p'");
  assert.equal(
    other.prepare("SELECT count(*) AS n FROM chunk_embeddings WHERE chunk_id='a'").get().n,
    0,
  );
});

test('embedding space transitions fence stale writers including ABA and distinguish native dimension requests', (t) => {
  const { db, v } = open(t);
  page(db, 'p', 'ds');
  const a = chunk(db, 'a', 'content');
  const b = new VectorStore(db);
  assert.equal(v.activate('m', 2, 'baseA'), true);
  assert.equal(b.activate('m', 2, 'baseA'), false);
  assert.equal(v.isActive('m', 2, 'baseA'), true);
  assert.equal(v.save('m', [a], [[1, 0]], 2), 1);
  assert.equal(b.activate('m', 2, 'baseB'), true);
  assert.equal(b.coverage('m', 2).embeddedChunks, 0);
  assert.deepEqual(v.nearest('m', [1, 0], 5), []);
  assert.equal(v.save('m', [a], [[0, 1]], 2), 0);
  b.activate('m', 2, 'baseA');
  assert.equal(v.isActive('m', 2), false);
  assert.equal(v.coverage('m', 2).embeddedChunks, 0);
  assert.equal(v.save('m', [a], [[0, 1]], 2), 0);
  b.activate('m', undefined, 'baseA');
  assert.equal(b.coverage('m').embeddedChunks, 0);
  assert.equal(b.save('m', [a], [[1, 0, 0]]), 1);
  assert.throws(() => b.save('m', [a], [[1, 0]]), /changed its native dimensions/);
  assert.deepEqual(ids(b.nearest('m', [1, 0, 0], 5)), ['a']);
});

test('v6 vectors stay warm across local and remote recall writes, and rollbacks cannot poison the committed matrix', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-vector-recall-'));
  const path = join(dir, 'cache.sqlite');
  const { db, v } = open(t, path);
  const id = '00000000-0000-4000-8000-000000000007';
  page(db, id, 'source');
  const a = chunk(db, 'a', 'apple', id),
    b = chunk(db, 'b', 'banana', id);
  v.activate('m', 2);
  v.save(
    'm',
    [a, b],
    [
      [1, 0],
      [0, 1],
    ],
    2,
  );
  db.exec('DROP VIEW active_data_sources');
  restoreV6Schema(db);
  initialize(db);
  ensureSourceScope(db);
  const { db: other } = open(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = Object.getPrototypeOf(db.prepare('SELECT 1'));
  const iterate = probe.iterate;
  let loads = 0;
  t.mock.method(probe, 'iterate', function (...args) {
    if (this.sourceSQL.includes('SELECT e.chunk_id,e.content_hash,e.vector_f32')) loads++;
    return iterate.apply(this, args);
  });
  const hits = () => ids(v.nearest('m', [1, 0], 3));
  assert.deepEqual(hits(), ['a', 'b']);
  for (const connection of [db, other]) {
    new MemoryStore(connection).reinforce([
      { page_id: id, scope: '', count: 1, at: '2026-01-01T00:00:00Z' },
    ]);
    connection.exec(
      "UPDATE data_sources SET role='notes'; UPDATE sources SET scope=scope,status=status; UPDATE chunk_embeddings SET updated_at='2026-01-02'",
    );
    assert.deepEqual(hits(), ['a', 'b']);
  }
  assert.equal(db.prepare('SELECT access_count FROM sources').get().access_count, 2);
  assert.equal(loads, 1);
  db.exec("BEGIN; UPDATE sources SET status='archived'");
  assert.deepEqual(hits(), []);
  db.exec('ROLLBACK');
  assert.deepEqual(hits(), ['a', 'b']);
  assert.equal(loads, 2);
  // This committed update reaches the same integer stamp as the rolled-back archive.
  other.exec("UPDATE chunk_embeddings SET vector_f32=x'000080bf00000000' WHERE chunk_id='a'");
  assert.deepEqual(hits(), ['b', 'a']);
  other.exec("UPDATE sources SET status='archived'");
  assert.deepEqual(hits(), []);
  other.exec("UPDATE sources SET status='active'");
  assert.deepEqual(hits(), ['b', 'a']);
  other.exec("DELETE FROM data_sources WHERE data_source_id='source'");
  assert.deepEqual(hits(), []);
  other.exec("INSERT INTO data_sources(data_source_id,role) VALUES('source','general')");
  assert.deepEqual(hits(), ['b', 'a']);
  other.exec('UPDATE data_sources SET enabled=0');
  assert.deepEqual(hits(), []);
  other.exec('UPDATE data_sources SET enabled=1');
  assert.deepEqual(hits(), ['b', 'a']);
  db.exec("INSERT INTO connection_source_ids VALUES('other')");
  assert.deepEqual(hits(), []);
  db.exec('BEGIN; DELETE FROM connection_source_ids');
  assert.deepEqual(hits(), ['b', 'a']);
  db.exec('ROLLBACK');
  assert.deepEqual(hits(), []);
  db.exec('DELETE FROM connection_source_ids');
  assert.deepEqual(hits(), ['b', 'a']);
});

test('compiled float64 SIMD and restricted scalar fallback agree for every signed score and odd tail', (t) => {
  const cap = 2 ** 22;
  const count = 521;
  const dims = 65;
  const generated = allocatePackedVectors(count, dims, cap);
  assert.equal(typeof generated.scores, 'function');
  const unavailable = t.mock.method(WebAssembly, 'Instance', function () {
    throw new WebAssembly.CompileError('dynamic code generation is disabled');
  });
  const fallback = allocatePackedVectors(count, dims, cap);
  unavailable.mock.restore();
  assert.equal(fallback.scores, undefined);
  assert.equal(fallback.stride, dims);
  let seed = 13;
  const vector = () =>
    normalizeVector(
      Array.from({ length: dims }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32 - 0.5;
      }),
    );
  const tail = new Float64Array(dims);
  tail[dims - 1] = Number.MIN_VALUE;
  const tiny = normalizeVector(tail);
  tail[dims - 1] = -Number.MAX_VALUE;
  const huge = normalizeVector(tail);
  for (let i = 0; i < count; i++) {
    const value = i === 0 ? tiny : i === 1 ? huge : vector();
    generated.values.set(value, i * generated.stride);
    fallback.values.set(value, i * fallback.stride);
  }
  for (const query of [tiny, huge, vector(), vector()]) {
    const scores = generated.scores(query);
    for (let i = 0; i < count; i++)
      assert.equal(scores[i], dotProduct(fallback.values, i * fallback.stride, query));
  }
});

test('densely indexed nearest neighbors match a scalar reference with full, sparse and dense scope filters', (t) => {
  const { db, v } = open(t);
  page(db, 'p', 'ds');
  const dims = 65;
  v.activate('m', dims);
  const query = normalizeVector(Array.from({ length: dims }, (_, j) => Math.cos(j * 2.5)));
  const candidates = [];
  for (let group = 0; group < 8; group++) {
    const rows = Array.from({ length: 64 }, (_, i) =>
      chunk(db, String(group * 64 + i).padStart(3, '0'), 't' + (group * 64 + i)),
    );
    const vectors = rows.map((row) =>
      Array.from({ length: dims }, (_, j) => Math.sin((Number(row.chunk_id) + 1) * (j + 1))),
    );
    v.save('m', rows, vectors, dims);
    for (const [i, row] of rows.entries())
      candidates.push({
        id: row.chunk_id,
        score: dotProduct(normalizeVector(vectors[i]), 0, query),
      });
  }
  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  for (const eligible of [
    undefined,
    new Set(candidates.filter((_, i) => i % 9 === 0).map((x) => x.id)),
    new Set(candidates.filter((_, i) => i % 9 !== 0).map((x) => x.id)),
  ]) {
    const expected = candidates.filter((x) => !eligible || eligible.has(x.id)).slice(0, 10);
    assert.deepEqual(
      ids(v.nearest('m', query, 10, eligible)),
      expected.map((x) => x.id),
    );
  }
});
