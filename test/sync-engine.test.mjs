import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalHash } from '../dist/domain/types.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { SyncEngine } from '../dist/sync/sync-engine.js';

const firstEdit = '2026-02-01T04:15:00.000Z';
const lateEdit = '2026-02-01T04:14:22.000Z';

function page(dataSource, title, edit = firstEdit) {
  const id = randomUUID();
  const properties = { Name: { title: [{ plain_text: title }] } };
  return {
    source: {
      page_id: id,
      data_source_id: dataSource,
      title,
      kind: 'note',
      scope: '',
      tags: [],
      source_url: 'https://www.notion.so/' + id,
      status: 'active',
      last_edited_time: edit,
      content_hash: canonicalHash(title),
      synced_at: firstEdit,
      raw_properties: properties,
    },
    blocks: [],
    media_assets: [],
  };
}

function setup(t, path = ':memory:') {
  const store = new SqliteStore(path);
  t.after(() => store.close());
  const primary = randomUUID();
  const extra = randomUUID();
  store.bind(primary, [extra]);
  const pages = new Map();
  const schemas = new Map([
    [primary, 'primary-v1'],
    [extra, 'extra-v1'],
  ]);
  const queries = [];
  const reads = [];
  const api = {
    async validateSchema(id) {
      return schemas.get(id);
    },
    async *listPages(since, sourceId, inventory) {
      queries.push({ sourceId, since, inventory });
      for (const p of pages.values()) {
        if (
          p.source.status === 'active' &&
          p.source.data_source_id === sourceId &&
          (since === null || p.source.last_edited_time >= since)
        ) {
          yield entry(p);
        }
      }
    },
    async getPage(id, options) {
      reads.push({ id, options });
      return structuredClone(pages.get(id));
    },
  };
  return {
    store,
    primary,
    extra,
    api,
    pages,
    schemas,
    queries,
    reads,
    engine: new SyncEngine(store, api),
  };
}
function entry(p) {
  return {
    id: p.source.page_id,
    last_edited_time: p.source.last_edited_time,
    properties_hash: canonicalHash(p.source.raw_properties),
  };
}
function add(map, p) {
  map.set(p.source.page_id, p);
  return p.source.page_id;
}

test('per-source overlap includes late lower timestamps and persists all IDs tied at the high watermark', async (t) => {
  const { store, primary, extra, engine, pages, queries, reads } = setup(t);
  const a = add(pages, page(primary, 'a'));
  const b = add(pages, page(primary, 'b'));
  add(pages, page(extra, 'secondary', '2026-02-01T00:00:00.000Z'));
  await engine.sync();
  queries.length = 0;
  reads.length = 0;
  const c = add(pages, page(primary, 'late tie'));
  const late = add(pages, page(primary, 'delayed', lateEdit));
  const result = await engine.sync({ data_source_id: primary });
  assert.deepEqual(
    reads.map((r) => r.id),
    [c, late],
  );
  assert.equal(result.pagesSkippedUnchanged, 2);
  assert.equal(result.pagesUpdated, 2);
  assert.equal(result.pagesScanned, 4);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].since, '2026-02-01T04:14:00.000Z');
  const [main, second] = store.dataSources();
  assert.equal(main.data_source_id, primary);
  assert.deepEqual(main.watermark_page_ids, [a, b, c].sort());
  assert.equal(main.watermark_iso, firstEdit);
  assert.equal(second.watermark_iso, '2026-02-01T00:00:00.000Z');
  assert.equal(result.last_synced_edited_time, firstEdit);
});

test('a changed source schema forces full block hydration for that source even outside the overlap', async (t) => {
  const { primary, extra, engine, pages, schemas, reads, queries, store } = setup(t);
  const historic = add(pages, page(primary, 'old', '2020-01-01T00:00:00.000Z'));
  const recent = add(pages, page(primary, 'recent'));
  add(pages, page(extra, 'secondary'));
  await engine.sync();
  schemas.set(primary, 'primary-v2');
  reads.length = queries.length = 0;
  const swept = await engine.sync({ mode: 'tombstone_sweep', data_source_id: primary });
  assert.equal(swept.pagesUpdated, 0);
  assert.equal(store.dataSources()[0].schema_hash, 'primary-v1');
  const result = await engine.sync({ data_source_id: primary });
  assert.equal(queries.at(-1).since, null);
  assert.equal(result.mode, 'full');
  assert.deepEqual(
    reads.map((r) => r.id),
    [historic, recent],
  );
  assert.ok(reads.every((r) => !r.options.previous));
  assert.equal(store.dataSources()[0].schema_hash, 'primary-v2');
});

test('a targeted live refresh survives a concurrent incomplete ID view; unrelated reads and page jobs can proceed', async (t) => {
  const { primary, store, engine, api, pages } = setup(t);
  const p = page(primary, 'keep this page');
  const id = add(pages, p);
  const unrelated = add(pages, page(primary, 'second page'));
  await engine.sync();
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  api.listPages = async function* () {
    paused.resolve();
    await resume.promise;
    yield entry(pages.get(unrelated));
  };
  const sweep = engine.sync({ mode: 'tombstone_sweep', data_source_id: primary });
  await paused.promise;
  try {
    assert.equal(store.search({ query: 'keep' })[0].page_id, id);
    const refreshed = await engine.sync({ page_id: id });
    assert.equal(refreshed.pagesUpdated, 1);
  } finally {
    resume.resolve();
  }
  assert.equal((await sweep).pagesArchivedTombstoned, 0);
  assert.equal(store.getPage(id).source.status, 'active');
});

test('a later event waits for a same-page foreground mutation; different pages hydrate independently', async (t) => {
  const { primary, engine, pages, reads } = setup(t);
  const id = add(pages, page(primary, 'old'));
  const other = add(pages, page(primary, 'parallel'));
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const editing = engine.withPage(id, async () => {
    started.resolve();
    await release.promise;
    pages.get(id).source.title = 'new';
  });
  await started.promise;
  const same = engine.sync({ page_id: id });
  try {
    await engine.sync({ page_id: other });
    assert.deepEqual(
      reads.map((r) => r.id),
      [other],
    );
  } finally {
    release.resolve();
  }
  await Promise.all([same, editing]);
  assert.deepEqual(
    reads.map((r) => r.id),
    [other, id],
  );
});

test('moved pages refresh under the real owner and survive a later inventory of the former source', async (t) => {
  const { primary, extra, engine, pages, api, store, reads } = setup(t);
  const item = page(primary, 'moved');
  const id = add(pages, item);
  await engine.sync();
  item.source.data_source_id = extra;
  const refreshed = await engine.sync({ page_id: id });
  assert.equal(refreshed.pagesUpdated, 1);
  assert.deepEqual(reads.at(-1).options, { sourceId: primary });
  assert.equal(store.getPage(id).source.data_source_id, extra);
  api.listPages = async function* () {};
  const removed = await engine.sync({ mode: 'tombstone_sweep', data_source_id: primary });
  assert.equal(removed.pagesArchivedTombstoned, 0);
  assert.equal(store.getPage(id).source.status, 'active');
});

test('a listing ahead of the page GET holds its cursor and leaves durable work until the page catches up', async (t) => {
  const { primary, engine, pages, api, store } = setup(t);
  const item = page(primary, 'cached');
  const id = add(pages, item);
  await engine.sync();
  const future = '2026-02-01T04:19:00.000Z';
  api.listPages = async function* () {
    yield { id, last_edited_time: future, properties_hash: canonicalHash({ Name: 'future' }) };
  };
  const result = await engine.sync({ data_source_id: primary });
  assert.equal(result.pagesDeferred, 1);
  assert.equal(result.pagesUpdated, 0);
  assert.equal(store.dataSources()[0].watermark_iso, firstEdit);
  const job = store.jobs.claim();
  assert.equal(job.job_type, 'sync_page');
  assert.equal(job.target_id, id);
  assert.equal(job.payload.minimum_edited_time, future);
  await assert.rejects(engine.sync({ page_id: id }, future), /behind/);
  item.source.last_edited_time = future;
  item.source.title = 'caught up';
  assert.equal((await engine.sync({ page_id: id }, future)).pagesUpdated, 1);
  assert.equal(store.getPage(id).source.title, 'caught up');
});

test('a late full-page GET cannot resurrect a page archived by another cache connection', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kb-sync-cas-'));
  const path = join(temp, 'cache.sqlite');
  const { primary, engine, api, pages, store } = setup(t, path);
  const other = new SqliteStore(path);
  t.after(() => {
    other.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const id = add(pages, page(primary, 'live'));
  await engine.sync();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const get = api.getPage.bind(api);
  api.getPage = async (...args) => {
    const old = await get(...args);
    started.resolve();
    await resume.promise;
    return old;
  };
  const slowRead = engine.sync({ page_id: id });
  await started.promise;
  try {
    assert.equal(other.markArchived(id), 1);
  } finally {
    resume.resolve();
  }
  const result = await slowRead;
  assert.equal(result.pagesUpdated, 0);
  assert.equal(result.pagesDeferred, 1);
  assert.equal(store.getPage(id).source.status, 'archived');
});

test('a delayed page 404 cannot archive content refreshed by a different worker', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kb-404-cas-'));
  const path = join(temp, 'cache.sqlite');
  const { primary, store } = setup(t, path);
  const other = new SqliteStore(path);
  t.after(() => {
    other.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const item = page(primary, 'old');
  store.upsertPage(item);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const remote = new NotionApiClient({
    dataSourceId: primary,
    token: 'fixture',
    fetch: async () => {
      started.resolve();
      await resume.promise;
      return new Response(null, { status: 404 });
    },
  });
  const slowRead = new SyncEngine(store, remote).sync({ page_id: item.source.page_id });
  await started.promise;
  try {
    item.source.title = 'newest';
    other.upsertPage(item);
  } finally {
    resume.resolve();
  }
  const result = await slowRead;
  assert.equal(result.pagesArchivedTombstoned, 0);
  assert.equal(result.pagesDeferred, 1);
  assert.equal(store.getPage(item.source.page_id).source.title, 'newest');
  assert.equal(store.getPage(item.source.page_id).source.status, 'active');
});

test('an old page GET also honors the most recent edit already committed in the cache', async (t) => {
  const { engine, primary, store, pages } = setup(t);
  const item = page(primary, 'fresh');
  const id = add(pages, item);
  await engine.sync();
  item.source.last_edited_time = lateEdit;
  item.source.title = 'stale';
  await assert.rejects(engine.sync({ page_id: id }), /behind/);
  assert.equal(store.getPage(id).source.title, 'fresh');
});
