import assert from 'node:assert/strict';
import test from 'node:test';
import { warmCache, warmNotion } from '../scripts/bootstrap-env.ts';
import { finalFixture, rich } from './final-runtime-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';

test('warmup exhausts Notion cursors, counts each source in FTS, then verifies real embedding coverage', async (t) => {
  const f = await finalFixture(t);
  for (const [i, source] of [f.sources[0], ...f.sources].entries()) {
    const page = f.page('Notebook ' + i, source);
    f.append(page, { type: 'paragraph', paragraph: { rich_text: rich('Calibrated sample ' + i) } });
  }
  const send = globalThis.fetch;
  let cursors = 0;
  t.mock.method(globalThis, 'fetch', async (input, opts) => {
    const url = new URL(input);
    if (url.origin === f.origin) return send(input, opts);
    assert.equal(url.origin, 'https://api.notion.com');
    const response = await send(f.origin + '/notion' + url.pathname + url.search, opts);
    if (!url.pathname.endsWith('/query')) return response;
    const payload = await response.json();
    if (payload.results.length <= 1) return Response.json(payload);
    const cursor = JSON.parse(opts.body).start_cursor;
    if (cursor) cursors++;
    return Response.json({
      ...payload,
      results: cursor ? payload.results.slice(1) : payload.results.slice(0, 1),
      has_more: !cursor,
      next_cursor: cursor ? null : 'fixture-page-two',
    });
  });
  const env = {
    ...fixtureEnv(),
    NOTION_TOKEN: 'fixture-notion',
    NOTION_DATA_SOURCE_ID: f.sources[0],
    KB_EXTRA_DATA_SOURCE_IDS: 'entities=' + f.sources[1],
    KB_CACHE_PATH: f.cache,
    KB_TRANSPORT: 'http',
    KB_WEBHOOK_PORT: '1',
    KB_ENABLE_WRITES: 'true',
    KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS: '1',
  };
  assert.deepEqual(await warmNotion(env), {
    pages: 3,
    blocks: 3,
    ftsChunks: 6,
    embeddings: { status: 'skipped_unconfigured', totalChunks: 6, embeddedChunks: 0 },
  });
  assert.equal(cursors, 1);
  assert.equal(f.calls.embeddings.length, 0);
  const model = {
    ...env,
    KB_EMBEDDING_MODEL: 'test-vectors',
    KB_EMBEDDING_BASE_URL: f.origin + '/v1',
    KB_EMBEDDING_API_KEY: 'fixture-embed',
    KB_EMBEDDING_DIMENSIONS: '3',
  };
  const indexed = await warmNotion(model);
  assert.deepEqual(indexed.embeddings, { status: 'indexed', totalChunks: 6, embeddedChunks: 6 });
  const sent = f.calls.embeddings.length;
  assert.ok(sent > 0);
  assert.deepEqual(await warmNotion(model), indexed);
  assert.equal(f.calls.embeddings.length, sent);
  assert.equal(f.calls.writes.length, 0);
});

const counts = { sources: 2, blocks: 3, fts_chunks: 5 };
const status = (embeddedChunks) => ({
  counts,
  embeddings: { embeddingModel: 'test', totalChunks: 4, embeddedChunks },
});

test('warmup rechecks deferred pages and partial embedding results until coverage converges', async () => {
  const deferred = [2, 1, 0],
    indexed = [1, 3, 4],
    pending = [1, 0];
  const result = await warmCache({
    sync: async (input) => {
      assert.deepEqual(input, { mode: 'full' });
      return { pagesDeferred: deferred.shift() };
    },
    status: () => status(indexed.shift()),
    indexEmbeddings: async () => ({ failed: 0, pendingChunks: pending.shift() }),
  });
  assert.equal(result.ftsChunks, 5);
  assert.equal(result.embeddings.embeddedChunks, 4);
  assert.deepEqual([deferred.length, indexed.length, pending.length], [0, 0, 0]);
});

test('warmup rejects incomplete FTS, stalled sync and stalled or failed embedding work', async () => {
  await assert.rejects(
    warmCache({ sync: async () => ({ pagesDeferred: 2 }) }),
    /stalled.*2 deferred/,
  );
  const sync = async () => ({ pagesDeferred: 0 });
  await assert.rejects(
    warmCache({ sync, status: () => ({ counts: { ...counts, fts_chunks: 0 }, embeddings: {} }) }),
    /FTS index/,
  );
  for (const failed of [0, 1]) {
    await assert.rejects(
      warmCache({
        sync,
        status: () => status(3),
        indexEmbeddings: async () => ({ failed, pendingChunks: 1 }),
      }),
      failed ? /failed for 1 jobs/ : /stalled.*1 chunks/,
    );
  }
});
