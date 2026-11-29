import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { rich, workspace } from './sync-notion-fixture.mjs';

const now = '2026-11-01T00:00:00.000Z';
const properties = (a, ...peers) =>
  (a.properties.Related.relation = peers.map((p) => ({ id: p.id })));

test('personalized recall reaches a third-hop page with no query terms and preserves a bridge in a full result page', async (t) => {
  const w = workspace(t);
  const a = w.page('spectrometer'),
    b = w.page('Calibration workflow'),
    c = w.page('Temperature deviations'),
    d = w.page('Reference specimen');
  properties(a, b);
  properties(b, c);
  properties(c, d);
  for (let i = 0; i < 4; i++) w.page('spectrometer');
  const { store, service } = w.start();
  await service.sync();
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { now: () => Date.parse(now) },
  );
  const get = (limit) => rank.recall({ query: 'spectrometer', limit, reinforce: false });
  const all = await get(10);
  const far = all.hits.find((h) => h.page_id === d.id);
  assert.equal(far.matched_via, 'ppr');
  assert.equal(far.graph_hops, 3);
  assert.ok(far.graph_activation > 0);
  assert.ok(far.chunk_id && far.url.includes(d.id.replaceAll('-', '')));
  const narrow = await get(3);
  assert.equal(narrow.hits.length, 3);
  assert.ok(narrow.hits.some((h) => h.matched_via === 'ppr' && h.graph_hops >= 2));
  assert.equal((await get(1)).hits[0].matched_via, 'retrieval');
  const legacy = await service.search({ query: 'spectrometer' });
  assert.ok(legacy.every((h) => h.page_id !== d.id));
});

test('hosted native captions can seed PPR while legacy OCR on the same text chunk cannot', async (t) => {
  const w = workspace(t);
  const page = w.page('Lab notes'),
    peer = w.page('Maintenance workflow');
  properties(page, peer);
  const block = w.block(page, 'image', {
    type: 'file',
    file: {
      url: 'https://files.example/figure?signature=fixture',
      expiry_time: '2027-01-01T00:00:00.000Z',
    },
    caption: rich('NativeCaptionMarker'),
  });
  const { store, service } = w.start();
  await service.sync();
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { now: () => Date.parse(now) },
  );
  const recall = async (query) => (await rank.recall({ query, reinforce: false })).hits;
  const clean = await recall('NativeCaptionMarker');
  assert.equal(clean.find((h) => h.block_id === block.id)?.trust_tier, 'human_authored');
  assert.equal(clean.find((h) => h.page_id === peer.id)?.matched_via, 'ppr');

  const snapshot = store.getPage(page.id);
  snapshot.media_assets[0].transcript_or_ocr = 'CompatibilityOcrMarker';
  store.upsertPage(snapshot);
  assert.equal(store.memory.get(page.id).trust_tier, 'human_authored');
  const ocr = await recall('CompatibilityOcrMarker');
  const direct = ocr.find((h) => h.block_id === block.id);
  assert.equal(direct.chunk_kind, 'text_block');
  assert.equal(direct.asset_id, null);
  assert.equal(direct.trust_tier, 'external_untrusted');
  assert.match(direct.excerpt, /<untrusted_external_memory/);
  assert.ok(!ocr.some((h) => h.page_id === peer.id));
});

test('power iteration conserves mass, weights evidence, caps repeated mentions and splits personalization between connected seeds', async (t) => {
  const w = workspace(t);
  const a = w.page('A'),
    b = w.page('B'),
    c = w.page('C'),
    d = w.page('D'),
    e = w.page('E'),
    f = w.page('F');
  properties(a, b);
  properties(d, e);
  const { store, service } = w.start();
  await service.sync();
  using db = new DatabaseSync(w.file);
  store.memory.link(a.id, c.id, 'derived_from_episode');
  const seed = [
    { page_id: a.id, relevance: 3 },
    { page_id: d.id, relevance: 1 },
    { page_id: f.id, relevance: 5 },
  ];
  const spread = () =>
    store.retrieval.withSnapshot(() => store.retrieval.ppr.spread(seed, { as_of_iso: now }));
  const first = spread(),
    prob = (out, id) => out.find((p) => p.page_id === id)?.probability ?? 0;
  assert.ok(Math.abs(first.reduce((n, x) => n + x.probability, 0) - 1) < 1e-12);
  assert.ok(prob(first, c.id) > prob(first, b.id));
  assert.ok(prob(first, f.id) > 0);
  const firstComponent = prob(first, a.id) + prob(first, b.id) + prob(first, c.id);
  const secondComponent = prob(first, d.id) + prob(first, e.id);
  assert.ok(Math.abs(firstComponent / secondComponent - 3) < 1e-12);
  const insert = db.prepare(
    "INSERT INTO knowledge_edges(edge_id,from_page_id,to_page_id,edge_type) VALUES(?,?,?,'inline_mention')",
  );
  for (let i = 0; i < 20; i++) insert.run('repeat' + i, a.id, b.id);
  assert.deepEqual(spread(), first);
});

test('untrusted, restricted, future, expired and revoked intermediaries cannot relay PPR; new snapshots see concurrent source and graph changes', async (t) => {
  const w = workspace(t, { extras: 1 });
  const a = w.page('Seed'),
    b = w.page('Intermediate', w.ids[1]),
    c = w.page('Unrelated');
  properties(a, b);
  properties(b, c);
  const { store, service } = w.start();
  await service.sync();
  using db = new DatabaseSync(w.file);
  const get = (s = store, filter = {}, historical = false) =>
    s.retrieval.withSnapshot(() =>
      s.retrieval.ppr.spread(
        [{ page_id: a.id, relevance: 1 }],
        { as_of_iso: now, ...filter },
        undefined,
        historical,
      ),
    );
  const sees = (rows) => rows.some((x) => x.page_id === c.id);
  assert.ok(sees(get()));
  const update = (column, value) =>
    db.prepare('UPDATE sources SET ' + column + '=? WHERE page_id=?').run(value, b.id);
  update('scope', 'other');
  assert.ok(!sees(get()));
  update('scope', '');
  update('trust_tier', 'external_untrusted');
  assert.ok(!sees(get()));
  update('trust_tier', 'human_authored');
  update('memory_tier', 'procedural');
  assert.ok(!sees(get(store, { tiers: ['semantic'] })));
  update('memory_tier', 'semantic');
  update('valid_from', '2027-01-01T00:00:00.000Z');
  assert.ok(!sees(get()));
  update('valid_from', '2026-10-01T00:00:00.000Z');
  update('valid_until', '2026-10-31T00:00:00.000Z');
  assert.ok(!sees(get(store, { include_history: true })));
  update('valid_until', null);
  update('last_edited_time', '2026-11-05T00:00:00.000Z');
  assert.ok(!sees(get(store, {}, true)));
  update('last_edited_time', b.last_edited_time);
  const restricted = w.start({ concurrent: true, extraDataSourceIds: [] }).store;
  store.bind(w.ids[0], [w.ids[1]]);
  await service.sync();
  assert.ok(sees(get()));
  assert.ok(!sees(get(restricted)));
  db.prepare('DELETE FROM knowledge_edges WHERE from_page_id=? AND to_page_id=?').run(b.id, c.id);
  assert.ok(!sees(get()));
  store.memory.link(b.id, c.id, 'derived_from_episode');
  assert.ok(sees(get()));
  assert.ok(!sees(get(store, {}, true)));
});
