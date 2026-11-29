import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { EmbeddingIndex } from '../dist/search/embedding-index.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { runWithLease } from '../dist/storage/sync-jobs.js';

const id = (n) => '91000000-0000-4000-a000-' + String(n).padStart(12, '0');
const now = '2026-06-01T12:34:56.000Z';

function upsert(store, texts, n = 1, dataSource = 90) {
  const pageId = id(n);
  store.upsertPage({
    source: {
      page_id: pageId,
      data_source_id: id(dataSource),
      title: '',
      kind: 'note',
      scope: '',
      tags: [],
      source_url: 'https://www.notion.so/' + pageId.replaceAll('-', ''),
      status: 'active',
      last_edited_time: now,
      synced_at: now,
      content_hash: 'fixture',
      raw_properties: {},
    },
    blocks: texts.map((plain_text, i) => ({
      block_id: id(n * 1000 + i),
      page_id: pageId,
      parent_block_id: null,
      position: i,
      block_type: 'paragraph',
      plain_text,
      markdown_fragment: plain_text,
      rich_metadata: {},
      last_edited_time: now,
    })),
    media_assets: [],
  });
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-embedding-'));
  const path = join(dir, 'cache.sqlite');
  const connections = [];
  const open = () => {
    const store = new SqliteStore(path);
    connections.push(store);
    store.bind(id(90), [id(91)]);
    return store;
  };
  const store = open();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    for (const connection of connections) connection.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db, open };
}

function provider(embed, profile = 'fixture') {
  return { embeddingModel: 'text-test', embeddingDimensions: 2, embeddingProfile: profile, embed };
}
const uniform = (texts) => texts.map(() => [2, -1]);

test('editing one of ten blocks gives nine cache hits, one API call and a free unchanged resync', async (t) => {
  const { store } = setup(t);
  const calls = [];
  const index = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      calls.push([...texts]);
      return uniform(texts);
    }),
  );
  const texts = Array.from({ length: 10 }, (_, i) => 'paragraph ' + i);
  upsert(store, texts);
  upsert(store, ['other source'], 2, 91);
  const first = await index.index({ page_id: id(1) });
  assert.deepEqual(
    [
      first.totalChunks,
      first.cacheHits,
      first.chunksEmbedded,
      first.embeddingCalls,
      first.pendingChunks,
    ],
    [10, 0, 10, 1, 0],
  );
  texts[6] = 'one changed block';
  upsert(store, texts);
  const second = await index.index({ data_source_id: id(90) });
  assert.deepEqual(second, {
    totalChunks: 10,
    cacheHits: 9,
    chunksEmbedded: 1,
    embeddingCalls: 1,
    staleChunks: 0,
    failed: 0,
    pendingChunks: 0,
  });
  assert.deepEqual(calls[1], ['one changed block']);
  upsert(store, texts);
  const third = await index.index({ page_id: id(1) });
  assert.deepEqual([third.cacheHits, third.embeddingCalls, third.pendingChunks], [10, 0, 0]);
  assert.equal(calls.length, 2);
  assert.equal(index.status().embeddedChunks, 10);
  assert.equal(index.status().totalChunks, 11);
  assert.equal((await index.index()).embeddingCalls, 1);
});

test('long Unicode chunks are pooled across complete bounded requests and retain their final passage', async (t) => {
  const { store, db } = setup(t);
  const calls = [];
  const index = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      calls.push([...texts]);
      return texts.map((s) => (s.includes('needle') ? [0, 4] : [3, 0]));
    }),
  );
  const long = '字😀'.repeat(44000) + 'needle';
  upsert(store, [long]);
  const result = await index.index();
  const parts = calls.flat();
  assert.equal(result.failed, 0);
  assert.equal(result.chunksEmbedded, 1);
  assert.equal(result.embeddingCalls, 2);
  assert.equal(calls[0].length, 64);
  assert.ok(calls.every((batch) => batch.length <= 64));
  assert.ok(parts.every((s) => Buffer.byteLength(s) <= 4096 && s.isWellFormed()));
  assert.equal(parts.join(''), long);
  const tail = Buffer.byteLength(parts.at(-1));
  const head = Buffer.byteLength(long) - tail;
  const blob = Buffer.from(db.prepare('SELECT vector_f32 FROM chunk_embeddings').get().vector_f32);
  assert.ok(Math.abs(blob.readFloatLE(4) - tail / Math.hypot(head, tail)) < 1e-6);
  assert.equal((await index.index()).embeddingCalls, 0);
});

test('opposing passages with extreme finite magnitudes have a deterministic unit vector', async (t) => {
  const { store, db } = setup(t);
  const index = new EmbeddingIndex(
    store,
    provider(async (texts) =>
      texts.map((s) => (s.startsWith('a') ? [Number.MAX_VALUE, 0] : [-Number.MIN_VALUE, 0])),
    ),
  );
  upsert(store, ['a'.repeat(4096) + 'b'.repeat(4096)]);
  const stats = await index.index();
  assert.equal(stats.chunksEmbedded, 1);
  const vector = Buffer.from(
    db.prepare('SELECT vector_f32 FROM chunk_embeddings').get().vector_f32,
  );
  assert.deepEqual([vector.readFloatLE(0), vector.readFloatLE(4)], [1, 0]);
});

test('configured high-dimensional models send smaller batches under the HTTP response limit', async (t) => {
  const { store } = setup(t);
  upsert(
    store,
    Array.from({ length: 40 }, (_, i) => 'block ' + i),
  );
  const batches = [];
  const dimensions = 16384;
  const sample = Array(dimensions).fill(0);
  sample[0] = 1;
  const runtime = {
    ...provider(async (texts) => {
      batches.push(texts.length);
      return texts.map(() => sample);
    }),
    embeddingDimensions: dimensions,
  };
  const stats = await new EmbeddingIndex(store, runtime).index();
  assert.deepEqual(batches, [32, 8]);
  assert.equal(stats.chunksEmbedded, 40);
});

test('a failed later batch is redacted, and another process resumes only the remaining hashes', async (t) => {
  const { store, db, open } = setup(t);
  upsert(
    store,
    Array.from({ length: 130 }, (_, i) => 'paragraph ' + i),
  );
  const batches = [];
  const index = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      batches.push(texts.length);
      if (batches.length === 2) throw Error('provider credential secret-marker');
      return uniform(texts);
    }),
  );
  const result = await index.index();
  assert.deepEqual(
    [result.failed, result.chunksEmbedded, result.pendingChunks, result.embeddingCalls],
    [1, 64, 66, 2],
  );
  assert.deepEqual(batches, [64, 64]);
  assert.equal(
    db
      .prepare("SELECT last_error FROM sync_jobs WHERE job_type='embed_chunks' AND status='queued'")
      .get().last_error,
    'Chunk embedding failed',
  );
  const peer = new EmbeddingIndex(
    open(),
    provider(async (texts) => {
      batches.push(texts.length);
      return uniform(texts);
    }),
  );
  const resumed = await peer.index();
  assert.deepEqual(
    [resumed.failed, resumed.chunksEmbedded, resumed.cacheHits, resumed.pendingChunks],
    [0, 66, 64, 0],
  );
  assert.deepEqual(batches, [64, 64, 64, 2]);
});

test('independent workers share a page lease and fence content edited during inference', async (t) => {
  const { store, open } = setup(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const seen = [];
  const blocked = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      seen.push(...texts);
      entered.resolve();
      await release.promise;
      return uniform(texts);
    }),
  );
  const peer = open();
  const other = new EmbeddingIndex(
    peer,
    provider(async (texts) => {
      seen.push(...texts);
      return uniform(texts);
    }),
  );
  upsert(store, ['old text']);
  blocked.prepare();
  other.prepare();
  const job = store.jobs.claimEmbedding();
  const pending = runWithLease(store.jobs, job, () => blocked.embedJob(job.target_id, job));
  await entered.promise;
  assert.equal((await other.index()).embeddingCalls, 0);
  upsert(peer, ['new text']);
  release.resolve();
  const stale = await pending;
  assert.deepEqual([stale.staleChunks, stale.chunksEmbedded], [1, 0]);
  assert.equal(other.status().embeddedChunks, 0);
  assert.equal((await other.index()).chunksEmbedded, 1);
  assert.deepEqual(seen, ['old text', 'new text']);
});

test('changing endpoints for the same model fences in-flight writes and stops the old worker', async (t) => {
  const { store, open } = setup(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const old = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      entered.resolve();
      await release.promise;
      return uniform(texts);
    }, 'space-A'),
  );
  const current = new EmbeddingIndex(
    open(),
    provider(async (texts) => texts.map(() => [0, 1]), 'space-B'),
  );
  upsert(store, ['stable text']);
  const staleRun = old.index();
  await entered.promise;
  current.prepare();
  assert.equal(old.isActive(), false);
  release.resolve();
  await assert.rejects(staleRun, /profile changed/);
  assert.equal(current.status().embeddedChunks, 0);
  assert.equal((await current.index()).chunksEmbedded, 1);
  assert.equal(old.status().hybridSearchReady, false);
  const reused = new EmbeddingIndex(
    store,
    provider(async (texts) => uniform(texts), 'space-B'),
  );
  reused.prepare();
  assert.equal(reused.status().hybridSearchReady, true);
  assert.equal(old.status().embeddedChunks, 0);
  await assert.rejects(() => old.index(), /profile changed/);
  const defaultProfile = new EmbeddingIndex(store, {
    ...provider(uniform),
    embeddingProfile: undefined,
  });
  defaultProfile.prepare();
  assert.equal(defaultProfile.isActive(), true);
  new EmbeddingIndex(store, provider(uniform, 'space-C')).prepare();
  assert.equal(defaultProfile.isActive(), false);
});

test('removing a long block mid-request suppresses its remaining passages and schedules surviving siblings', async (t) => {
  const { store, open } = setup(t);
  const peer = open();
  upsert(store, ['untouched', 'x'.repeat(4096 * 70) + 'removed-tail']);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const batches = [];
  const index = new EmbeddingIndex(
    store,
    provider(async (texts) => {
      batches.push([...texts]);
      if (batches.length === 1) {
        entered.resolve();
        await release.promise;
      }
      return uniform(texts);
    }),
  );
  index.prepare();
  const original = store.jobs.claimEmbedding();
  const pending = runWithLease(store.jobs, original, () =>
    index.embedJob(original.target_id, original),
  );
  await entered.promise;
  upsert(peer, ['untouched']);
  release.resolve();
  assert.equal((await pending).embeddingCalls, 1);
  const followup = store.jobs.claimEmbedding();
  assert.ok(followup);
  await runWithLease(store.jobs, followup, () => index.embedJob(followup.target_id, followup));
  assert.deepEqual(batches[1], ['untouched']);
  assert.equal(
    batches.flat().some((s) => s.includes('removed-tail')),
    false,
  );
  assert.equal(index.status().embeddedChunks, 1);
});

test('unconfigured indexing and blank pages cause no provider work', async (t) => {
  const { store } = setup(t);
  const fail = () => assert.fail('Unexpected provider call');
  const absent = new EmbeddingIndex(store, {
    embeddingModel: null,
    embeddingDimensions: null,
    embed: fail,
  });
  upsert(store, ['', ' \n\t ']);
  await assert.rejects(absent.index(), /unconfigured/);
  const configured = new EmbeddingIndex(store, provider(fail));
  const result = await configured.index();
  assert.deepEqual(
    [result.totalChunks, result.embeddingCalls, configured.status().hybridSearchReady],
    [0, 0, false],
  );
});
