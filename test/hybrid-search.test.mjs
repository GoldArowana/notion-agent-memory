import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';

const now = Date.UTC(2026, 1, 1);
function hit(id, excerpt, fields = {}) {
  return {
    chunk_id: id,
    page_id: 'page-' + id,
    block_id: 'block-' + id,
    asset_id: null,
    chunk_kind: 'text_block',
    chunk_index: 0,
    block_type: 'paragraph',
    chunk_content_hash: 'hash ' + excerpt,
    content_hash: 'v1',
    modality: null,
    title: 'Notebook',
    heading_path: ['Design'],
    scope: 'work',
    page_number: null,
    start_ms: null,
    end_ms: null,
    time_range: null,
    speaker: null,
    context_before: 'Context before',
    context_after: 'Context after',
    url: 'https://www.notion.so/' + id,
    kind: 'note',
    tags: [],
    last_edited_time: '2024-01-01T00:00:00Z',
    score: 1,
    excerpt,
    ...fields,
  };
}

// Supply deterministic candidate lists. The real vector scan, FTS and network provider have independent tests.
function fixture(items) {
  const rows = new Map(items.map((h) => [h.chunk_id, h])),
    state = {
      lexical: [],
      dense: [],
      signals: new Map(),
      embeds: 0,
      reranks: [],
      active: true,
      onEmbed: null,
      onRerank: null,
    };
  const visible = (h, input) =>
    h &&
    (!input.scope || h.scope === input.scope) &&
    (!input.modality || h.modality === input.modality);
  const projection = {
    lexical(input, limit) {
      return state.lexical
        .map((id) => rows.get(id))
        .filter((h) => visible(h, input))
        .slice(0, limit);
    },
    hydrate(ids, input, withText) {
      return ids
        .map((id) => rows.get(id))
        .filter((h) => visible(h, input))
        .map((h) => (withText ? { ...h, rerank_text: h.excerpt + ' body' } : h));
    },
    hasEligibleChunk(input) {
      return [...rows.values()].some((h) => visible(h, input));
    },
    allowedChunkIds(input) {
      return new Set([...rows].filter(([, h]) => visible(h, input)).map(([id]) => id));
    },
    graphSignals() {
      return state.signals;
    },
  };
  const vectors = {
    isActive: () => state.active,
    hasCurrent: () => state.dense.length > 0,
    nearest(_model, _query, limit, allowed) {
      return state.dense
        .filter(([id]) => allowed.has(id))
        .slice(0, limit)
        .map(([id, similarity]) => ({
          chunk_id: id,
          chunk_content_hash: rows.get(id).chunk_content_hash,
          similarity,
        }));
    },
  };
  const provider = {
    embeddingModel: 'demo',
    embeddingDimensions: 2,
    rerankModel: null,
    async embed() {
      state.embeds++;
      await state.onEmbed?.();
      return [[1, 0]];
    },
    async rerank(query, docs, n) {
      state.reranks.push({ query, docs, n });
      return await state.onRerank(docs);
    },
  };
  const search = new HybridSearch({ vectors, retrieval: projection }, provider, () => now);
  return { rows, state, provider, search: (input) => search.search(input) };
}

test('RRF recovers a diagram without literal tokens and boosts literal identifier evidence', async () => {
  const diagram = hit('diagram', '滚动发布回退路径', {
    chunk_kind: 'image_vlm',
    asset_id: 'figure',
    modality: 'image',
  });
  const literal = hit('literal', 'Set WRITE_FENCE_42 to enforce the guard.');
  const partial = hit('partial', 'Fence 42 permits asynchronous writes.');
  const f = fixture([diagram, literal, partial]);
  f.state.dense = [
    ['diagram', 0.93],
    ['partial', 0.8],
    ['literal', 0.2],
  ];
  const [answer] = await f.search({ query: 'rollback architecture' });
  assert.equal(answer.chunk_id, 'diagram');
  assert.equal(answer.retrieval.lexical_rank, null);
  assert.equal(answer.retrieval.cosine, 0.93);
  assert.equal(answer.url, diagram.url);
  assert.equal(answer.retrieval.rrf_score, 1 / 61);
  f.state.lexical = ['literal', 'partial'];
  const [precise] = await f.search({ query: 'WRITE_FENCE_42' });
  assert.equal(precise.chunk_id, 'literal');
  assert.equal(precise.retrieval.rrf_score, 2.25 / 61 + 1 / 63);
});

test('graph proximity and optional half-life influence fusion; cross-encoder orders the fused head', async () => {
  const f = fixture([
    hit('old', 'alpha'),
    hit('fresh', 'beta', { last_edited_time: new Date(now).toISOString() }),
  ]);
  f.state.lexical = ['old', 'fresh'];
  f.state.dense = [
    ['fresh', 0.81],
    ['old', 0.8],
  ];
  let results = await f.search({ query: 'runbook' });
  assert.equal(results[0].chunk_id, 'old');
  results = await f.search({ query: 'runbook', recency_boost: true });
  assert.equal(results[0].chunk_id, 'fresh');
  assert.equal(results[0].retrieval.recency_boost, 0.08);
  f.state.signals.set('page-fresh', { inbound: 3, seedNeighbors: 1 });
  results = await f.search({ query: 'runbook' });
  assert.equal(results[0].chunk_id, 'fresh');
  assert.ok(results[0].retrieval.graph_boost > 0);
  f.provider.rerankModel = 'cross';
  f.state.onRerank = (docs) => {
    assert.match(docs[0], /^\[Notebook \| Design \| text_block\]\nbeta body$/);
    return [
      { index: 1, score: 4 },
      { index: 0, score: 0.2 },
    ];
  };
  results = await f.search({ query: 'runbook' });
  assert.equal(results[0].chunk_id, 'old');
  assert.equal(results[0].retrieval.rerank_score, 4);
  assert.equal(Object.hasOwn(results[0], 'rerank_text'), false);
  results = await f.search({ query: 'runbook', rerank: false });
  assert.equal(results[0].chunk_id, 'fresh');
  assert.equal(f.state.reranks.length, 1);
});

test('fallback retains BM25 results, explicit semantic failure is actionable, empty scopes send nothing', async () => {
  const one = hit('one', 'lexeme');
  const f = fixture([one]);
  f.state.lexical = ['one'];
  f.state.dense = [['one', 0.9]];
  f.provider.embeddingModel = null;
  const [lexical] = await f.search({ query: 'lexeme' });
  assert.equal(lexical.retrieval.mode, 'lexical');
  assert.equal(lexical.score, one.score);
  assert.equal(f.state.embeds, 0);
  await assert.rejects(f.search({ query: 'lexeme', mode: 'semantic' }), /configured embedding/);
  f.provider.embeddingModel = 'demo';
  assert.deepEqual(await f.search({ query: 'ignored', scope: 'empty' }), []);
  assert.equal(f.state.embeds, 0);
  f.state.onEmbed = () => {
    throw new Error('provider-secret');
  };
  const [degraded] = await f.search({ query: 'lexeme' });
  assert.deepEqual(degraded.retrieval.degraded_stages, ['embedding']);
  await assert.rejects(
    f.search({ query: 'lexeme', mode: 'semantic' }),
    /^Error: Semantic query embedding failed$/,
  );
  f.state.onEmbed = null;
  f.provider.rerankModel = 'cross';
  f.state.onRerank = () => {
    throw new Error('private');
  };
  assert.deepEqual((await f.search({ query: 'lexeme' }))[0].retrieval.degraded_stages, [
    'reranker',
  ]);
});

test('rereads restrictions after each remote stage and omits edited or revoked material', async () => {
  const f = fixture([hit('keep', 'public'), hit('move', 'private'), hit('edited', 'authored')]);
  f.state.lexical = ['move', 'keep', 'edited'];
  f.state.dense = [
    ['move', 1],
    ['keep', 0.9],
    ['edited', 0.7],
  ];
  f.provider.rerankModel = 'cross';
  f.state.onEmbed = () => {
    f.rows.get('move').scope = 'other';
  };
  f.state.onRerank = (docs) => {
    assert.equal(
      docs.some((doc) => doc.includes('private')),
      false,
    );
    f.rows.get('edited').chunk_content_hash = 'edited-during-rerank';
    return docs.map((_, index) => ({ index, score: 1 }));
  };
  const rows = await f.search({ query: 'test', scope: 'work' });
  assert.deepEqual(
    rows.map((h) => h.chunk_id),
    ['keep'],
  );
});

test('identical passages on one page retain their block locations; distinct timed citations survive', async () => {
  const parent = 'p';
  const one = hit('one', 'Repeated', { page_id: parent });
  const two = hit('two', 'Repeated', { page_id: parent });
  const moment = {
    page_id: parent,
    modality: 'video',
    asset_id: 'video',
    block_id: 'native-block',
    chunk_kind: 'video_segment',
  };
  const f = fixture([
    one,
    two,
    hit('early', 'Repeat', {
      ...moment,
      start_ms: 12000,
      end_ms: 60000,
      time_range: '00:12–01:00',
    }),
    hit('late', 'Repeat', {
      ...moment,
      start_ms: 72000,
      end_ms: 120000,
      time_range: '01:12–02:00',
    }),
  ]);
  f.state.lexical = ['one', 'two', 'early', 'late'];
  const results = await f.search({ query: 'repeat' });
  assert.equal(results.length, 3);
  assert.equal(results[0].additional_citations[0].block_id, two.block_id);
  assert.deepEqual(
    results.slice(1).map((h) => [h.block_id, h.time_range]),
    [
      ['native-block', '00:12–01:00'],
      ['native-block', '01:12–02:00'],
    ],
  );
});

test('reranker receives at most 30 candidates and a partial response keeps the rest in order', async () => {
  const ids = Array.from({ length: 45 }, (_, index) => 'p' + String(index).padStart(2, '0'));
  const f = fixture(ids.map((id) => hit(id, 'excerpt ' + id)));
  f.state.lexical = ids;
  f.provider.rerankModel = 'cross';
  f.state.onRerank = () => [{ index: 29, score: 0.99 }];
  const ranked = await f.search({ query: 'excerpt', mode: 'lexical', limit: ids.length });
  assert.equal(f.state.reranks[0].n, 30);
  assert.equal(f.state.reranks[0].docs.length, 30);
  assert.deepEqual(
    ranked.map((row) => row.chunk_id),
    ['p29', ...ids.filter((id) => id !== 'p29')],
  );
  assert.equal(ranked[0].retrieval.rerank_score, 0.99);
  assert.equal(ranked[1].retrieval.rerank_score, null);
  assert.equal(f.state.embeds, 0);
});

test('a model-space change while reranking discards old semantic matches', async () => {
  const f = fixture([hit('one', 'original'), hit('two', 'semantic')]);
  f.state.lexical = ['one'];
  f.state.dense = [['two', 0.98]];
  f.provider.rerankModel = 'cross';
  f.state.onRerank = () => {
    f.state.active = false;
    return [{ index: 0, score: 1 }];
  };
  const [only] = await f.search({ query: 'original' });
  assert.equal(only.chunk_id, 'one');
  assert.equal(only.retrieval.mode, 'lexical');
  assert.equal(only.retrieval.cosine, null);
  assert.deepEqual(only.retrieval.degraded_stages, ['embedding']);
  f.state.active = true;
  assert.deepEqual(await f.search({ query: 'original', mode: 'semantic' }), []);
});
