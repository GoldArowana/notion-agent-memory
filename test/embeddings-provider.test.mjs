import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { OpenAICompatibleEmbeddings, loadEmbeddingConfig } from '../dist/ai/embeddings.js';

async function fixture(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = {
      path: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    };
    calls.push(call);
    const answer = respond(call);
    if (answer.redirect) return res.writeHead(307, { Location: answer.redirect }).end();
    res
      .writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(answer.body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { base: 'http://127.0.0.1:' + server.address().port, calls };
}

test('retrieval activation is explicit and dimensions, base URL and key scopes are validated', () => {
  const provider = (env) => new OpenAICompatibleEmbeddings(loadEmbeddingConfig(env));
  const ai = { KB_AI_API_KEY: 'fixture-vision' };
  assert.equal(provider(ai).embeddingModel, null);
  assert.equal(
    provider({ ...ai, KB_EMBEDDING_BASE_URL: 'https://example.test' }).embeddingModel,
    null,
  );
  assert.equal(
    provider({ KB_EMBEDDING_API_KEY: 'fixture-embedding' }).embeddingModel,
    'text-embedding-3-small',
  );
  assert.equal(provider({ ...ai, KB_EMBEDDING_MODEL: 'embed' }).embeddingModel, 'embed');
  assert.equal(
    provider({
      ...ai,
      KB_AI_BASE_URL: 'https://host.test/a/v1',
      KB_EMBEDDING_BASE_URL: 'https://host.test/b/v1',
      KB_EMBEDDING_MODEL: 'embed',
    }).embeddingModel,
    null,
  );
  assert.equal(
    provider({ ...ai, KB_RERANK_BASE_URL: 'https://other.test/v1', KB_RERANK_MODEL: 'rank' })
      .rerankModel,
    null,
  );
  assert.equal(
    provider({ KB_EMBEDDING_BASE_URL: 'http://localhost:11434', KB_EMBEDDING_MODEL: 'local' })
      .embeddingModel,
    'local',
  );
  for (const dimensions of ['0', '2.2', '1e2', '65537']) {
    assert.throws(
      () => provider({ KB_EMBEDDING_DIMENSIONS: dimensions }),
      /KB_EMBEDDING_DIMENSIONS/,
    );
  }
  assert.throws(
    () => provider({ KB_EMBEDDING_BASE_URL: 'http://secret@thirdparty.test' }),
    (error) => !error.message.includes('secret') && error.message.includes('KB_EMBEDDING_BASE_URL'),
  );
  const config = { ...ai, KB_EMBEDDING_MODEL: 'embed', KB_EMBEDDING_DIMENSIONS: '3' };
  assert.equal(
    provider(config).embeddingProfile,
    provider({ ...config, KB_AI_API_KEY: 'other' }).embeddingProfile,
  );
  assert.notEqual(
    provider(config).embeddingProfile,
    provider({ ...config, KB_AI_BASE_URL: 'https://other.test' }).embeddingProfile,
  );
});

test('batched embeddings bind vectors to requested input indices; reranker uses a distinct endpoint and top_n', async (t) => {
  const embedding = await fixture(t, () => ({
    body: {
      data: [
        { index: 1, embedding: [0, 2] },
        { index: 0, embedding: [3, 0] },
      ],
    },
  }));
  const rerank = await fixture(t, () => ({
    body: {
      results: [
        { index: 1, relevance_score: 0.96 },
        { index: 0, relevance_score: 0.21 },
      ],
    },
  }));
  const provider = new OpenAICompatibleEmbeddings({
    aiBaseUrl: embedding.base,
    aiApiKey: 'fixture-embed',
    embeddingModel: 'multilingual',
    embeddingDimensions: 2,
    rerankBaseUrl: rerank.base,
    rerankApiKey: 'fixture-rerank',
    rerankModel: 'cross-encoder',
  });
  assert.deepEqual(await provider.embed(['架构', 'temporal']), [
    [3, 0],
    [0, 2],
  ]);
  assert.deepEqual(embedding.calls, [
    {
      path: '/v1/embeddings',
      auth: 'Bearer fixture-embed',
      body: { model: 'multilingual', input: ['架构', 'temporal'], dimensions: 2 },
    },
  ]);
  const docs = ['[Title | section] excerpt', 'diagram'];
  assert.deepEqual(await provider.rerank('部署', docs, 1), [{ index: 1, score: 0.96 }]);
  assert.deepEqual(rerank.calls, [
    {
      path: '/v1/rerank',
      auth: 'Bearer fixture-rerank',
      body: { model: 'cross-encoder', query: '部署', documents: docs, top_n: 1 },
    },
  ]);
});

test('local keyless model discovery does not forward another base credential or request dimensions implicitly', async (t) => {
  const f = await fixture(t, (call) => ({
    body: call.path.endsWith('/rerank')
      ? { data: [{ index: 0, score: -0.25 }] }
      : { data: [{ index: 0, embedding: [1, 2, 3] }] },
  }));
  const provider = new OpenAICompatibleEmbeddings({
    aiBaseUrl: f.base + '/private',
    aiApiKey: 'private-fixture-key',
    embeddingBaseUrl: f.base + '/local/v1',
    embeddingModel: 'local',
    rerankModel: 'rank',
  });
  await provider.embed(['one']);
  assert.deepEqual(await provider.rerank('one', ['one'], 1), [{ index: 0, score: -0.25 }]);
  assert.deepEqual(
    f.calls.map((c) => c.auth),
    [undefined, undefined],
  );
  assert.deepEqual(
    f.calls.map((c) => c.path),
    ['/local/v1/embeddings', '/local/v1/rerank'],
  );
  assert.equal('dimensions' in f.calls[0].body, false);
});

test('missing, duplicate and inconsistent provider rows are rejected without partial vectors or private text in diagnostics', async (t) => {
  const data = [
    { data: [{ index: 0, embedding: [1] }] },
    {
      data: [
        { index: 0, embedding: [1] },
        { index: 0, embedding: [1] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [1] },
        { index: 1, embedding: [2, 3] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [0] },
        { index: 1, embedding: [1] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [1] },
        { index: 1, embedding: [null] },
      ],
    },
    {
      results: [
        { index: 1, relevance_score: 0.6 },
        { index: 1, relevance_score: 0.3 },
      ],
    },
    { results: [{ index: 2, score: 1 }] },
    { results: [{ index: 1, score: 'secret-document' }] },
  ];
  const f = await fixture(t, () => ({ body: data.shift() }));
  const p = new OpenAICompatibleEmbeddings({
    embeddingBaseUrl: f.base,
    embeddingModel: 'e',
    rerankModel: 'r',
  });
  for (let i = 0; i < 5; i++)
    await assert.rejects(p.embed(['private-source', 'b']), /Embedding provider returned/);
  for (let i = 0; i < 3; i++)
    await assert.rejects(p.rerank('private-query', ['a', 'b'], 1), /Reranker returned an invalid/);
  const prev = f.calls.length;
  await assert.rejects(p.embed(Array(65).fill('a')), /maximum 64/);
  await assert.rejects(p.embed([' ']), /nonempty/);
  await assert.rejects(p.rerank('q', ['a'], 2), /top_n/);
  assert.equal(f.calls.length, prev);
});

test('redirects and remote error bodies never disclose credentials or redeliver retrieval input', async (t) => {
  const destination = await fixture(t, () => ({ body: {} }));
  const f = await fixture(t, ({ path }) =>
    path.endsWith('rerank')
      ? { status: 401, body: { error: 'sensitive prompt with bearer' } }
      : { redirect: destination.base + '/target' },
  );
  const p = new OpenAICompatibleEmbeddings({
    embeddingBaseUrl: f.base,
    embeddingApiKey: 'fixture-embed',
    embeddingModel: 'e',
    rerankModel: 'r',
  });
  await assert.rejects(p.embed(['sensitive']), /AI provider connection failed/);
  await assert.rejects(
    p.rerank('sensitive', ['a'], 1),
    (e) => e.message === 'AI provider returned HTTP 401',
  );
  assert.equal(destination.calls.length, 0);
});
