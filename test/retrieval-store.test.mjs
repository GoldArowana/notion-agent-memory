import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, rich } from './sync-notion-fixture.mjs';

test('BM25 weights title, heading, tag and body, resolves literal identifiers and keeps neighbor context', async (t) => {
  const w = workspace(t);
  const title = w.page('Recallneedle');
  const section = w.page('Section');
  const heading = w.block(section, 'heading_1', { rich_text: rich('Recallneedle') });
  const nested = w.block(section, 'paragraph', { rich_text: rich('Inside this section') });
  const tag = w.page('Tagged');
  const body = w.page('Body');
  w.block(body, 'paragraph', { rich_text: rich('Before the citation') });
  const passage = w.block(body, 'paragraph', { rich_text: rich('Recallneedle') });
  w.block(body, 'paragraph', { rich_text: rich('After the citation') });
  const identifiers = w.page('Incident report');
  w.block(identifiers, 'paragraph', { rich_text: rich('Class ERR_X 42 detected') });
  const exact = w.block(identifiers, 'paragraph', { rich_text: rich('Class ERR_X-42 detected') });
  const { store, service } = w.start();
  await service.sync();
  const snapshot = store.getPage(tag.id);
  snapshot.source.tags = ['Recallneedle'];
  store.upsertPage(snapshot);
  const query = { query: 'recallneedle' };
  const hits = store.retrieval.lexical(query, 20);
  const pos = (chunkId) => {
    const index = hits.findIndex((h) => h.chunk_id === chunkId);
    assert.ok(index >= 0, chunkId);
    return index;
  };
  assert.ok(pos('page:' + title.id) < pos('block:' + nested.id));
  assert.ok(pos('block:' + nested.id) < pos('page:' + tag.id));
  assert.ok(pos('page:' + tag.id) < pos('block:' + passage.id));
  assert.equal(store.search({ query: 'ERR_X-42' })[0].block_id, exact.id);
  const ids = ['block:' + passage.id, 'block:' + nested.id];
  const [p, n] = store.retrieval.hydrate(ids, query, true);
  assert.deepEqual([p.chunk_id, n.chunk_id], ids);
  assert.deepEqual(
    [p.context_before, p.context_after, p.rerank_text],
    ['Before the citation', 'After the citation', 'Recallneedle'],
  );
  assert.deepEqual(n.heading_path, ['Recallneedle']);
  heading.heading_1.rich_text = rich('事务恢复');
  await service.sync({ page_id: section.id });
  assert.ok(!store.search(query).some((h) => h.page_id === section.id));
  assert.ok(store.search({ query: '事务恢复' }).some((h) => h.block_id === nested.id));
});

test('lexical, vector allowlist and fresh citation hydration apply identical filters and source scope', async (t) => {
  const w = workspace(t, { extras: 1 });
  const article = w.page('Digest', w.ids[1], '2026-10-15T00:15:00.000Z');
  const image = w.block(article, 'image', {
    type: 'external',
    external: { url: 'https://example.org/photo' },
    caption: rich('Diagramneedle'),
  });
  const other = w.page('Other');
  w.block(other, 'paragraph', { rich_text: rich('Diagramneedle') });
  article.properties.Related.relation = [{ id: other.id }];
  const { store, service } = w.start();
  await service.sync();
  const page = store.getPage(article.id);
  Object.assign(page.source, { kind: 'resource', scope: 'lab', tags: ['red', 'blue'] });
  store.upsertPage(page);
  const sel = store.retrieval;
  const input = {
    query: 'diagramneedle',
    kind: 'resource',
    scope: 'lab',
    tags: ['blue', 'red'],
    modality: 'image',
    data_source_id: w.ids[1].replaceAll('-', ''),
    date_range: { from: '2026-10-14T20:15:00-04:00', to: '2026-10-15' },
  };
  const id = 'block:' + image.id;
  const [hit] = sel.lexical(input, 5);
  assert.equal(hit.chunk_id, id);
  assert.equal(hit.modality, 'image');
  assert.equal(hit.data_source_id, w.ids[1]);
  assert.ok(sel.allowedChunkIds(input).has(id));
  assert.equal(sel.hydrate([id], input)[0].chunk_id, id);
  for (const extra of [
    { scope: 'other' },
    { kind: 'note' },
    { tags: ['red', 'missing'] },
    { modality: 'video' },
    { data_source_id: w.ids[0] },
    { date_range: { to: '2026-10-14' } },
    { date_range: { from: '2026-10-15T08:15:01+08:00' } },
  ]) {
    const missed = { ...input, ...extra };
    assert.deepEqual(sel.lexical(missed, 5), []);
    assert.equal(sel.allowedChunkIds(missed).has(id), false);
    assert.deepEqual(sel.hydrate([id], missed), []);
  }
  assert.equal(sel.allowedChunkIds({ query: 'x' }), undefined);
  assert.throws(
    () => sel.lexical({ ...input, date_range: { from: '2026-02-30' } }, 5),
    /date_range/,
  );
  assert.throws(
    () => sel.lexical({ ...input, date_range: { from: '2026-10-16', to: '2026-10-10' } }, 5),
    /date_range/,
  );
  assert.deepEqual(sel.graphSignals([other.id], [article.id]).get(other.id), {
    inbound: 1,
    seedNeighbors: 1,
  });
  assert.ok(sel.pageSamples(article.id, 8, { scope: 'lab' }).includes('Diagramneedle'));
  assert.deepEqual(sel.pageSamples(article.id, 8, { scope: 'other' }), []);
  const limited = w.start({ concurrent: true, extraDataSourceIds: [] }).store.retrieval;
  assert.deepEqual(limited.hydrate([id], { query: '' }), []);
  assert.deepEqual(limited.pageSamples(article.id), []);
  assert.equal(limited.graphSignals([other.id], [article.id]).has(other.id), false);
  store.markArchived(article.id);
  assert.deepEqual(sel.hydrate([id], input), []);
  assert.deepEqual(sel.pageSamples(article.id), []);
  assert.equal(sel.graphSignals([other.id], [article.id]).has(other.id), false);
});
