import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking, loadMemoryRankingConfig } from '../dist/search/memory-ranking.js';
import { workspace, rich } from './sync-notion-fixture.mjs';

const syntheticTime = Date.parse('2026-11-01T10:00:00Z');
function ranker(store, overrides = {}) {
  const state = { now: syntheticTime };
  const provider = {
    embeddingModel: null,
    embeddingDimensions: null,
    rerankModel: null,
    ...overrides,
  };
  const rank = new MemoryRanking(store, new HybridSearch(store, provider, () => state.now), {
    now: () => state.now,
  });
  return { rank, state };
}

test('memory recall resolves old terminology to the current belief; historical and boundary queries retain the visible chain', async (t) => {
  const w = workspace(t, { extras: 1 });
  const mysql = w.page('MySQL catalog', w.ids[0]),
    pg = w.page('PostgreSQL cutover', w.ids[1]),
    newest = w.page('Document database');
  w.block(pg, 'paragraph', { rich_text: rich('Use PostgreSQL for the catalog') });
  const { store, service } = w.start();
  await service.sync();
  const one = '2026-10-16T10:00:00.000Z',
    two = '2026-10-18T10:00:00.000Z';
  store.memory.supersede(mysql.id, pg.id, one);
  store.memory.supersede(pg.id, newest.id, two);
  const { rank } = ranker(store);
  const get = (query, fields = {}) => rank.recall({ query, reinforce: false, ...fields });
  const current = await get('MySQL');
  assert.deepEqual(
    current.hits.map((h) => [h.page_id, h.matched_via]),
    [[newest.id, 'supersedes']],
  );
  assert.deepEqual(current.lineage, []);
  const old = await get('MySQL', { as_of_iso: '2026-10-16T09:59:59.999Z' });
  assert.deepEqual(
    old.hits.map((h) => h.page_id),
    [mysql.id],
  );
  assert.equal(old.hits[0].memory.superseded_by_page_id, null);
  const atBoundary = await get('MySQL', { as_of_iso: one });
  assert.deepEqual(
    atBoundary.hits.map((h) => h.page_id),
    [pg.id],
  );
  const history = await get('MySQL', { include_superseded: true });
  assert.deepEqual(
    new Set(history.hits.map((h) => h.page_id)),
    new Set([mysql.id, pg.id, newest.id]),
  );
  assert.deepEqual(
    new Set(history.lineage.map((e) => e.from_page_id + '>' + e.to_page_id)),
    new Set([pg.id + '>' + mysql.id, newest.id + '>' + pg.id]),
  );
  const asOfHistory = await get('MySQL', { include_history: true, as_of_iso: one });
  assert.deepEqual(new Set(asOfHistory.hits.map((h) => h.page_id)), new Set([mysql.id, pg.id]));
  assert.ok(!JSON.stringify(asOfHistory).includes(newest.id));
  const restricted = w.start({ concurrent: true, extraDataSourceIds: [] }).store;
  const result = await ranker(restricted).rank.recall({
    query: 'MySQL',
    include_history: true,
    reinforce: false,
  });
  assert.deepEqual(
    result.hits.map((h) => h.page_id),
    [mysql.id],
  );
  assert.ok(!JSON.stringify(result).includes(pg.id));
  assert.deepEqual(result.lineage, []);
});

test('temporal and tier restrictions apply before the top-k cut and are refreshed after reranking', async (t) => {
  const w = workspace(t);
  const expired = w.page('Buildsnap');
  for (let n = 0; n < 210; n++)
    w.block(expired, 'paragraph', { rich_text: rich('Buildsnap stale ' + n) });
  const valid = w.page('Release instructions');
  w.block(valid, 'paragraph', { rich_text: rich('Buildsnap current') });
  const wrong = w.page('Buildsnap semantic');
  const { store, service } = w.start();
  await service.sync();
  const cutoff = new Date(syntheticTime + 100).toISOString();
  store.memory.patch(expired.id, {
    memory_tier: 'procedural',
    valid_until: '2026-10-31T00:00:00.000Z',
  });
  store.memory.patch(valid.id, { memory_tier: 'procedural', valid_until: cutoff });
  const { rank, state } = ranker(store, {
    rerankModel: 'fixture',
    async rerank(q, docs) {
      assert.ok(docs.every((d) => !d.includes('stale') && !d.includes('semantic')));
      state.now += 200;
      return docs.map((_, i) => ({ index: i, score: 1 }));
    },
  });
  assert.ok(
    store.retrieval.allowedChunkIds({
      query: 'Buildsnap',
      memory: { tiers: ['procedural'], as_of_iso: new Date(syntheticTime).toISOString() },
    }).size < 10,
  );
  assert.deepEqual(
    (await rank.recall({ query: 'Buildsnap', tiers: ['procedural'], limit: 1, reinforce: false }))
      .hits,
    [],
  );
  const past = await rank.recall({
    query: 'Buildsnap',
    tiers: ['procedural'],
    as_of_iso: new Date(syntheticTime).toISOString(),
    limit: 1,
    reinforce: false,
  });
  assert.equal(past.hits[0].page_id, valid.id);
  assert.notEqual(past.hits[0].page_id, wrong.id);
});

test('equal lexical evidence ranks reinforced events first; asynchronous updates count each returned page once and respect moved scopes', async (t) => {
  const w = workspace(t);
  const first = w.page('Build test'),
    second = w.page('Build test');
  for (const p of [first, second])
    for (let i = 0; i < 2; i++) w.block(p, 'paragraph', { rich_text: rich('Build test') });
  const { store, service } = w.start();
  await service.sync();
  const past = '2025-10-01T00:00:00.000Z';
  for (const p of [first, second])
    store.memory.patch(p.id, { memory_tier: 'episodic', importance: 0.15, occurred_at: past });
  store.memory.reinforce([
    {
      page_id: second.id,
      scope: '',
      count: 7,
      at: new Date(syntheticTime - 3600000).toISOString(),
    },
  ]);
  const { rank } = ranker(store);
  const read = await rank.recall({ query: 'Build test' });
  assert.deepEqual(
    read.hits.map((h) => h.page_id),
    [second.id, first.id],
  );
  assert.equal(read.hits[0].relevance, read.hits[1].relevance);
  assert.ok(read.hits[0].activation > read.hits[1].activation);
  assert.ok(read.hits[0].additional_citations.length >= 1);
  assert.equal(store.memory.get(second.id).access_count, 7);
  await rank.recall({ query: 'Build test', reinforce: false });
  const version = store.pageRevision(second.id);
  const moved = store.getPage(first.id);
  moved.source.scope = 'moved';
  store.upsertPage(moved);
  for (let i = 0; i < 50 && store.memory.get(second.id).access_count === 7; i++) await delay(5);
  assert.equal(store.memory.get(second.id).access_count, 8);
  assert.equal(store.memory.get(first.id).access_count, 0);
  assert.equal(store.pageRevision(second.id), version);
  rank.flush();
});

test('bootstrap pins deterministic core content under a UTF-8 budget; core never decays and optional tier half-lives change activation', async (t) => {
  const w = workspace(t),
    a = w.page('写作偏好'),
    b = w.page('约束🪶'),
    c = w.page('Build recap');
  for (const p of [a, b, c])
    w.block(p, 'paragraph', { rich_text: rich('Build 记忆🪶'.repeat(30)) });
  const { store, service } = w.start();
  await service.sync();
  for (const p of [a, b]) store.memory.patch(p.id, { memory_tier: 'core', importance: 0.9 });
  store.memory.patch(c.id, { memory_tier: 'episodic' });
  const { rank, state } = ranker(store);
  const before = rank.bootstrap({ max_tokens: 170 });
  assert.equal(before.included_core, 2);
  assert.equal(before.omitted_core, 0);
  assert.equal(Buffer.byteLength(before.context), before.tokens_used);
  assert.ok(before.tokens_used <= 170);
  assert.match(before.context, new RegExp(a.id));
  assert.match(before.context, new RegExp(b.id));
  assert.ok(!before.context.includes('\uFFFD'));
  const tiny = rank.bootstrap({ max_tokens: 1 });
  assert.equal(tiny.context, '');
  assert.equal(tiny.omitted_core, 2);
  const lookup = () => rank.recall({ query: 'Build', reinforce: false });
  const current = await lookup();
  state.now += 365 * 86400000;
  const later = await lookup();
  const activation = (hits, id) => hits.hits.find((h) => h.page_id === id).activation;
  assert.equal(activation(current, a.id), activation(later, a.id));
  assert.ok(activation(current, c.id) > activation(later, c.id));
  assert.equal(rank.bootstrap({ max_tokens: 170 }).context, before.context);
  const options = loadMemoryRankingConfig({ KB_MEMORY_EPISODIC_HALF_LIFE_DAYS: '365' });
  const slow = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { ...options, now: () => syntheticTime },
  );
  assert.ok(
    activation(await slow.recall({ query: 'Build', reinforce: false }), c.id) >
      activation(current, c.id),
  );
  assert.throws(
    () => loadMemoryRankingConfig({ KB_MEMORY_EPISODIC_HALF_LIFE_DAYS: '0' }),
    /positive/,
  );
});
test('bounded bootstrap keeps a full pin count, skips unnecessary scans and selects only visible, valid high-salience rows', async (t) => {
  const w = workspace(t, { extras: 1 });
  const pins = Array.from({ length: 12 }, (_, i) => w.page('Pin ' + i));
  const old = w.page('Old meeting'),
    fresh = w.page('Recent walkthrough'),
    future = w.page('Future plan'),
    foreign = w.page('Unregistered episode', w.ids[1]);
  const { store, service } = w.start();
  await service.sync();
  for (const { id } of pins) store.memory.patch(id, { memory_tier: 'core' });
  for (const { id } of [old, fresh, future, foreign])
    store.memory.patch(id, { memory_tier: 'episodic', importance: 0.8 });
  store.memory.patch(old.id, { occurred_at: '2025-01-01T00:00:00Z' });
  store.memory.patch(fresh.id, { occurred_at: new Date(syntheticTime).toISOString() });
  store.memory.patch(future.id, { valid_from: '2027-01-01T00:00:00Z', importance: 1 });
  store.memory.patch(foreign.id, { importance: 1 });
  store.bind(w.ids[0]);
  const { rank } = ranker(store);
  const candidates = t.mock.method(store.memory, 'bootstrapRecent');
  const tiny = rank.bootstrap({ max_tokens: 45 });
  assert.equal(tiny.omitted_core, pins.length);
  assert.equal(candidates.mock.callCount(), 0);
  const large = rank.bootstrap({ max_tokens: 2000 });
  assert.equal(large.included_core, pins.length);
  assert.equal(large.included_other, 2);
  assert.ok(large.context.indexOf(fresh.id) < large.context.indexOf(old.id));
  assert.ok(!large.context.includes(future.id) && !large.context.includes(foreign.id));
  assert.deepEqual(rank.bootstrap({ scope: 'unmatched' }).context, '');
});

test('a failed reinforcement transaction preserves the pending counts for the next flush', async (t) => {
  const w = workspace(t),
    page = w.page('Recall outage');
  const { store, service } = w.start();
  await service.sync();
  const db = new DatabaseSync(w.file);
  const { rank } = ranker(store);
  try {
    db.exec(
      "CREATE TRIGGER local_counter_fault BEFORE UPDATE OF access_count ON sources BEGIN SELECT RAISE(ABORT,'busy counter'); END",
    );
    await rank.recall({ query: 'Recall outage' });
    await rank.recall({ query: 'Recall outage' });
    assert.throws(() => rank.flush(), /busy counter/);
    assert.equal(store.memory.get(page.id).access_count, 0);
    db.exec('DROP TRIGGER local_counter_fault');
    rank.flush();
    rank.flush();
    assert.equal(store.memory.get(page.id).access_count, 2);
  } finally {
    db.close();
  }
});
