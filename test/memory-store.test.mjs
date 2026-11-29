import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { restoreV6Schema, restoreV7Schema } from './memory-migration-fixture.mjs';

const id = (n) => '7a000000-0000-4000-8000-' + String(n).padStart(12, '0');
const one = '2022-01-01T00:00:00.000Z',
  two = '2022-02-01T00:00:00.000Z',
  three = '2022-03-01T00:00:00.000Z';
function page(n, fields = {}) {
  return {
    authorship: { creator: 'person', editor: 'person', verifiedEdition: true },
    source: {
      page_id: id(n),
      data_source_id: id(50),
      title: 'Source ' + n,
      kind: 'note',
      scope: 'lab',
      tags: [],
      source_url: '',
      status: 'active',
      last_edited_time: two,
      synced_at: three,
      created_time: one,
      content_hash: 'hash' + n,
      raw_properties: {},
      ...fields,
    },
    blocks: [],
    media_assets: [],
  };
}

test('v7 upgrades keep historical receipts, pending work, page visibility, vector bytes and FTS identities through two reopens', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v8-migration-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'cache.sqlite');
  {
    const store = new SqliteStore(file);
    try {
      store.bind(id(50), [id(51)]);
      store.upsertPage(page(1));
      store.upsertPage(page(2, { data_source_id: id(51), scope: 'private' }));
      store.memory.reinforce([{ page_id: id(1), scope: 'lab', count: 4, at: three }]);
      const receipt = store.memoryOperations.reserve(
        id(81),
        'remember',
        id(50),
        'ADD',
        null,
        { scope: 'lab' },
        () => {},
      );
      store.claimOperation(receipt.create_id, 'page', 'create', null);
      store.settleOperation(receipt.create_id, 'completed', { page_id: id(1) }, id(1));
      store.memoryOperations.finish(id(81), () => ({
        receipt: { operation_id: id(81), action: 'ADD', page_id: id(1) },
        scope: 'lab',
        pageSource: id(50),
      }));
      store.memoryOperations.reserve(
        id(82),
        'unfinished',
        id(50),
        'MERGE_UPDATE',
        id(1),
        { scope: 'lab' },
        () => {},
      );
      store.claimOperation(id(83), 'network-uncertain', 'update', id(2));
      store.vectors.activate('fixture', 2, 'local');
      for (const pageId of [id(1), id(2)]) {
        const chunks = store.vectors.pending(pageId, 'fixture', 2);
        assert.equal(
          store.vectors.save(
            'fixture',
            chunks,
            chunks.map(() => [3, 4]),
            2,
          ),
          1,
        );
      }
    } finally {
      store.close();
    }
  }
  db = new DatabaseSync(file);
  restoreV7Schema(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
  // Freeze the v7 column set before upgrading. Compare native values (including
  // vector BLOBs) and rowids while allowing v8 to add its own tables and fields.
  const reads = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all()
    .map(({ name }) => {
      const columns = db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name);
      return [
        name,
        db.prepare(
          'SELECT rowid,' +
            columns.map((c) => c.name).join(',') +
            ' FROM ' +
            name +
            ' ORDER BY rowid',
        ),
      ];
    });
  const snapshot = () => ({
    tables: Object.fromEntries(reads.map(([name, read]) => [name, read.all()])),
    hits: db
      .prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'source' ORDER BY rowid")
      .all(),
  });
  const v7 = snapshot();
  assert.equal(v7.hits.length, 2);
  for (let i = 0; i < 2; i++) {
    const store = new SqliteStore(file);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
      assert.deepEqual(snapshot(), v7);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.deepEqual(
        store.memory.list({ scope: 'lab' }).map((m) => [m.page_id, m.access_count]),
        [[id(1), 4]],
      );
      assert.equal(store.memoryOperations.read(id(82), 'unfinished', id(50)).state, 'pending');
      const summaries = db.prepare('SELECT l0_abstract,l1_overview FROM content_chunks').all();
      assert.ok(summaries.every((x) => x.l0_abstract && x.l1_overview));
      assert.equal(db.prepare('SELECT count(*) AS n FROM prospective_memories').get().n, 0);
    } finally {
      store.close();
    }
  }
});

test('v6 migration maps native properties and preserves prior page, graph and receipt identities on reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v7-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = join(dir, 'cache.sqlite');
  let store = new SqliteStore(name);
  store.upsertPage(
    page(1, {
      raw_properties: {
        Tier: { type: 'select', select: { name: 'core' } },
        Importance: { type: 'number', number: 0 },
        'Occurred At': { type: 'date', date: { start: '2019-01-09' } },
        Related: { type: 'relation', relation: [{ id: id(2) }] },
      },
    }),
  );
  store.upsertPage(page(2, { kind: 'inference' }));
  store.claimOperation(id(88), 'hash', 'create', null);
  store.settleOperation(id(88), 'completed', { page_id: id(2) }, id(2));
  store.close();
  const db = new DatabaseSync(name);
  const identity = () => db.prepare('SELECT edge_id FROM knowledge_edges ORDER BY edge_id').all();
  const edge = identity();
  restoreV6Schema(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  for (let i = 0; i < 2; i++) {
    store = new SqliteStore(name);
    const legacy = store.memory.get(id(1));
    assert.deepEqual(
      [
        legacy.memory_tier,
        legacy.epistemic_status,
        legacy.importance,
        legacy.confidence,
        legacy.occurred_at,
        legacy.valid_from,
        legacy.last_accessed_at,
        legacy.access_count,
      ],
      ['semantic', 'fact', 0, 0.8, '2019-01-09T00:00:00.000Z', '2019-01-09T00:00:00.000Z', null, 0],
    );
    const other = store.memory.get(id(2));
    assert.deepEqual(
      [other.memory_tier, other.epistemic_status, other.valid_from],
      ['semantic', 'hypothesis', two],
    );
    assert.equal(store.claimOperation(id(88), 'hash', 'create', null).operation.state, 'completed');
    assert.deepEqual(identity(), edge);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    store.close();
  }
  db.close();
});

test('as-of uses half-open intervals, hides a future successor, and preserves typed links through ordinary sync', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const a = page(1),
    b = page(2),
    out = page(3, { scope: 'elsewhere' });
  [a, b, out].forEach((p) => store.upsertPage(p));
  store.memory.supersede(id(1), id(2), two);
  store.memory.link(id(2), id(1), 'contradicts');
  assert.throws(() => store.memory.link(id(1), id(3), 'reinforces'), /scope/);
  store.upsertPage(a);
  store.upsertPage(b);
  const ids = (f) => store.memory.list({ scope: 'lab', ...f }).map((r) => r.page_id);
  assert.deepEqual(ids({ as_of_iso: '2021-01-01' }), []);
  assert.deepEqual(ids({ as_of_iso: one }), [id(1)]);
  const early = store.memory.list({ scope: 'lab', as_of_iso: one })[0];
  assert.equal(early.superseded_by_page_id, null);
  assert.deepEqual(ids({ as_of_iso: two }), [id(2)]);
  assert.deepEqual(ids({ include_history: true, as_of_iso: two }), [id(1), id(2)]);
  assert.equal(
    store.memory.list({ include_history: true, scope: 'lab', as_of_iso: three })[0]
      .superseded_by_page_id,
    id(2),
  );
  assert.deepEqual(
    store.graph
      .neighbors(id(2))
      .edges.map((e) => e.edge_type)
      .sort(),
    ['contradicts', 'supersedes'],
  );
  store.memory.supersede(id(1), id(2), two);
  assert.throws(() => store.memory.supersede(id(1), id(2), three), /already been superseded/);
  assert.throws(() => store.memory.supersede(id(2), id(3), three), /scope/);
  store.markArchived(id(2));
  assert.deepEqual(ids({ include_history: true }), [id(1)]);
  assert.equal(
    store.memory.list({ scope: 'lab', include_history: true })[0].superseded_by_page_id,
    null,
  );
});

test('local access reinforcement is additive, timestamp-monotonic and never changes page/sync versions', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.upsertPage(page(1));
  const before = store.pageRevision(id(1));
  const access = (count, at, scope = 'lab') => ({ page_id: id(1), scope, count, at });
  store.memory.reinforce([access(3, three), access(2, one), access(100, two, 'wrong')]);
  assert.throws(
    () => store.memory.reinforce([access(4, three), access(-1, three)]),
    /reinforcement/,
  );
  assert.equal(store.memory.get(id(1)).last_accessed_at, three);
  assert.equal(store.memory.get(id(1)).access_count, 5);
  assert.equal(store.pageRevision(id(1)), before);
  store.upsertPage(page(1, { last_edited_time: three }));
  assert.equal(store.memory.get(id(1)).access_count, 5);
  assert.equal(store.memory.get(id(1)).valid_from, one);
  assert.throws(() => store.memory.patch(id(1), { importance: 2 }), /CHECK/);
  assert.equal(store.memory.get(id(1)).importance, 0.5);
});

test('clearing a native Tier unpins a page, whereas absent columns preserve local choices', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const tier = (value) => ({
    Tier: { type: 'select', id: 'stable', select: value === null ? null : { name: value } },
  });
  store.upsertPage(page(1, { memory_tier: 'core', raw_properties: tier('core') }));
  store.upsertPage(page(1, { raw_properties: tier(null) }));
  assert.equal(store.memory.get(id(1)).memory_tier, 'semantic');
  store.memory.patch(id(1), { memory_tier: 'procedural' });
  store.upsertPage(page(1, { raw_properties: tier(null) }));
  assert.equal(store.memory.get(id(1)).memory_tier, 'procedural');
  store.upsertPage(page(1));
  assert.equal(store.memory.get(id(1)).memory_tier, 'procedural');
});

test('staged and disputed successor creates stay invisible for both current and historical queries', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.bind(id(50));
  store.upsertPage(page(1));
  const op = id(90);
  const draft = store.memoryOperations.reserve(
    op,
    'memory-op',
    id(50),
    'SUPERSEDE',
    id(1),
    {},
    () => {},
  );
  const child = draft.create_id;
  store.claimOperation(child, 'child-request', 'create', null);
  store.observeCreatedPage(child, id(2));
  assert.throws(() => store.releaseUnsentOperation(child, 'child-request'), /pending request/);
  store.upsertPage(page(2));
  assert.deepEqual(
    store.memory.list({ include_history: true }).map((x) => x.page_id),
    [id(1)],
  );
  assert.throws(() => store.observeCreatedPage(child, id(3)), /confirmed target/);
  store.settleOperation(child, 'completed', { page_id: id(2) }, id(2));
  for (const history of [false, true]) {
    assert.deepEqual(
      store.memory.list({ include_history: history }).map((x) => x.page_id),
      [id(1)],
    );
  }
  store.claimOperation(draft.update_id, 'conflicting-update', 'update', id(1));
  store.settleOperation(draft.update_id, 'failed', { message: 'Changed version' });
  assert.equal(store.memoryOperations.review(op, { review: true }), true);
  assert.deepEqual(
    store.memory.list({ include_history: true }).map((x) => x.page_id),
    [id(1)],
  );
});

test('confirmed capture defaults work at receipt time and on delayed sync while ordinary creates keep their tier', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.bind(id(50));
  for (const [n, first] of [
    [1, true],
    [2, false],
    [3, false],
  ]) {
    const p = page(n);
    if (first) store.upsertPage(p);
    store.claimOperation(id(100 + n), 'req' + n, 'create', null);
    store.settleOperation(
      id(100 + n),
      'completed',
      { cache_refreshed: first, ...(n < 3 ? { capture_tier: 'episodic' } : {}) },
      id(n),
    );
    if (!first) store.upsertPage(p);
    assert.equal(store.memory.get(id(n)).memory_tier, n < 3 ? 'episodic' : 'semantic');
    assert.equal(store.memory.get(id(n)).epistemic_status, n < 3 ? 'episode' : 'fact');
  }
});
