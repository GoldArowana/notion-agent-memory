import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { SyncScheduler, runSyncJob } from '../dist/sync/scheduler.js';
import { createWebhookHandler } from '../dist/sync/webhook-receiver.js';
import { workspace, epoch, instant, rich } from './sync-notion-fixture.mjs';

const blocksFetched = (calls) =>
  calls.filter((c) => c.category === 'blocks' && c.action === 'children').map((c) => c.id);
const mention = (id, label) => ({
  type: 'mention',
  mention: { type: 'page', page: { id } },
  plain_text: label,
});

test('fifty cached pages fetch exactly two changed roots across restart, including equal-time property changes, without losing media enrichment', async (t) => {
  const w = workspace(t),
    pages = Array.from({ length: 50 }, (_, i) => w.page('Paper ' + i));
  const first = w.block(pages[0], 'paragraph', { rich_text: rich('oldresult') });
  const audio = w.block(pages[0], 'audio', {
    type: 'file',
    file: { url: 'https://example.org/audio?sig=first', expiry_time: '2099-02-02T00:00:00.000Z' },
    caption: rich('interview'),
  });
  const sameTime = w.block(pages[1], 'paragraph', { rich_text: rich('unpublished') });
  const stableGroup = w.block(pages[0], 'toggle', { rich_text: rich('Appendix') });
  const nested = w.block(stableGroup, 'paragraph', { rich_text: rich('nestedneedle') });
  const setup = w.start();
  assert.equal((await setup.service.sync({ mode: 'full' })).pagesUpdated, 50);
  const snap = setup.store.getPage(pages[0].id);
  Object.assign(snap.media_assets[0], {
    persistent_uri: 's3://mirror/archive',
    sha256: 'a'.repeat(64),
    transcript_or_ocr: 'archiveneedle',
    processing_status: 'indexed',
  });
  setup.store.upsertPage(snap);

  const { store, service } = w.start();
  pages[0].last_edited_time = instant(1000);
  first.last_edited_time = instant(1000);
  first.paragraph.rich_text = rich('freshresult');
  audio.audio.file.url = 'https://example.org/audio?sig=renewed';
  pages[1].properties.Name.title = rich('Retitled at same timestamp');
  sameTime.paragraph.rich_text = rich('publishedneedle');
  w.calls.length = 0;
  const result = await service.sync({ mode: 'incremental' });
  assert.equal(result.pagesScanned, 50);
  assert.equal(result.pagesUpdated, 2);
  assert.equal(result.pagesSkippedUnchanged, 48);
  const changed = new Set([pages[0].id, pages[1].id]);
  assert.deepEqual(new Set(blocksFetched(w.calls)), changed);
  assert.equal(blocksFetched(w.calls).length, 2);
  assert.equal(
    w.calls.find((c) => c.action === 'query').body.filter.last_edited_time.on_or_after,
    instant(-60_000),
  );
  assert.equal(service.search({ query: 'publishedneedle' })[0].block_id, sameTime.id);
  assert.equal(service.search({ query: 'nestedneedle' })[0].block_id, nested.id);
  assert.equal(service.search({ query: 'archiveneedle' })[0].block_id, audio.id);
  const kept = store.getPage(pages[0].id).media_assets[0];
  assert.equal(kept.original_url, audio.audio.file.url);
  assert.equal(kept.sha256, 'a'.repeat(64));
  assert.equal(kept.persistent_uri, 's3://mirror/archive');
  assert.equal(kept.processing_status, 'indexed');

  const late = w.page('lateindex', w.ids[0], instant(-59_000));
  w.calls.length = 0;
  const catchup = await service.sync();
  assert.equal(catchup.pagesUpdated, 1);
  assert.deepEqual(blocksFetched(w.calls), [late.id]);
  assert.equal(
    w.calls.find((c) => c.action === 'query').body.filter.last_edited_time.on_or_after,
    instant(-59_000),
  );
});

test('incomplete inventories preserve live search, completed inventory archives missing pages without enumerating children, and a moved page rebinds', async (t) => {
  const w = workspace(t, { extras: 1 });
  const trash = w.page('trashneedle'),
    denied = w.page('deniedneedle'),
    moved = w.page('movingneedle'),
    keep = w.page('Keep'),
    other = w.page('Other', w.ids[1]);
  w.block(w.page('Secondary survivor', w.ids[1]), 'paragraph', { rich_text: rich('secondneedle') });
  w.page('Another active row');
  const { service, store } = w.start();
  await service.sync({ mode: 'full' });
  trash.in_trash = true;
  w.denied.add(denied.id);
  w.controls.maxPageSize = 1;
  w.controls.incompleteSource = w.ids[0];
  await assert.rejects(service.sync({ mode: 'tombstone_sweep' }));
  for (const word of ['trashneedle', 'deniedneedle', 'secondneedle'])
    assert.equal(service.search({ query: word }).length, 1);
  w.controls.incompleteSource = null;
  w.calls.length = 0;
  const reconciled = await service.sync({ mode: 'tombstone_sweep' });
  assert.equal(reconciled.pagesArchivedTombstoned, 2);
  assert.deepEqual(blocksFetched(w.calls), []);
  const inventoryCalls = w.calls.filter((c) => c.action === 'query');
  assert.ok(inventoryCalls.length >= 2);
  for (const { body, projected } of inventoryCalls) {
    assert.equal(body.page_size, 100);
    assert.deepEqual(projected, ['title']);
  }
  for (const page of [trash, denied])
    assert.equal(store.getPage(page.id).source.status, 'archived');
  for (const word of ['trashneedle', 'deniedneedle'])
    assert.equal(service.search({ query: word }).length, 0);
  for (const page of [keep, other]) assert.equal(store.getPage(page.id).source.status, 'active');

  moved.parent.data_source_id = w.ids[1];
  moved.last_edited_time = instant(2000);
  await service.sync({ page_id: moved.id });
  await service.sync({ mode: 'tombstone_sweep' });
  assert.equal(store.getPage(moved.id).source.data_source_id, w.ids[1]);
  assert.equal(service.search({ query: 'movingneedle' })[0].page_id, moved.id);
});

test('cross-source relation and block mention survive reopen; removed graph edges disappear with their FTS contents', async (t) => {
  const w = workspace(t, { extras: 1 });
  const source = w.page('Source'),
    note = w.page('Note', w.ids[1]),
    topic = w.page('Topic', w.ids[1]);
  source.properties.Related.relation = [{ id: note.id }];
  const cite = w.block(note, 'paragraph', {
    rich_text: [...rich('contextneedle '), mention(topic.id, 'Topic')],
  });
  const setup = w.start();
  await setup.service.sync({ mode: 'full' });
  const { service } = w.start();
  const one = service.getNeighbors(source.id, 1),
    two = service.getNeighbors(source.id, 2);
  assert.ok(one.nodes.some((n) => n.page_id === note.id && n.distance === 1));
  assert.ok(!one.nodes.some((n) => n.page_id === topic.id));
  assert.ok(two.nodes.some((n) => n.page_id === topic.id && n.distance === 2));
  const prop = two.edges.find((e) => e.edge_type === 'property_relation');
  assert.equal(prop.property_name, 'Related');
  assert.equal(prop.from_page_id, source.id);
  assert.equal(prop.to_page_id, note.id);
  const backlink = service
    .getNeighbors(topic.id, 1)
    .edges.find((e) => e.source_block_id === cite.id);
  assert.equal(backlink.from_page_id, note.id);
  assert.equal(backlink.edge_type, 'inline_mention');
  assert.match(backlink.snippet, /contextneedle/);
  assert.ok(backlink.url.endsWith('#' + cite.id.replaceAll('-', '')));
  cite.paragraph.rich_text = rich('revisedneedle');
  await service.sync({ page_id: note.id });
  assert.equal(service.getNeighbors(source.id, 2).edges.length, 1);
  assert.equal(service.search({ query: 'contextneedle' }).length, 0);
  assert.equal(service.search({ query: 'revisedneedle' })[0].block_id, cite.id);
});

test('authenticated content events converge after polling fast-skips an edit invisible in page metadata; a replay does not dispatch again', async (t) => {
  const w = workspace(t),
    page = w.page('Interview');
  const parent = w.block(page, 'toggle', { rich_text: rich('Outline') });
  const child = w.block(parent, 'paragraph', { rich_text: rich('outdatedneedle') });
  const { store, service } = w.start();
  await service.sync({ mode: 'full' });
  child.paragraph.rich_text = rich('eventneedle');
  w.calls.length = 0;
  assert.equal((await service.sync()).pagesSkippedUnchanged, 1);
  assert.deepEqual(blocksFetched(w.calls), []);
  const eventId = randomUUID(),
    secret = 'test-verification-secret';
  const body = JSON.stringify({
    id: eventId,
    timestamp: epoch,
    type: 'page.content_updated',
    entity: { type: 'page', id: page.id },
    data: { parent: { type: 'data_source', id: w.ids[0] } },
  });
  const done = Promise.withResolvers();
  let executions = 0,
    timer;
  const worker = new SyncScheduler({
    jobs: store.jobs,
    dataSources: () => store.dataSources(),
    runJob: async (job) => {
      executions++;
      try {
        await runSyncJob(service.syncEngine, job);
        done.resolve();
      } catch (e) {
        done.reject(e);
        throw e;
      }
    },
  });
  const server = createServer(
    createWebhookHandler({
      secret,
      jobs: store.jobs,
      dataSourceIds: w.ids,
      onJobsQueued: () => worker.wake(),
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const send = (signature) =>
      fetch('http://127.0.0.1:' + server.address().port + '/webhooks/notion', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notion-Signature': 'sha256=' + signature,
        },
        body,
      });
    assert.equal((await send('f'.repeat(64))).status, 401);
    const auth = createHmac('sha256', secret).update(body).digest('hex');
    worker.start();
    assert.equal((await send(auth)).status, 200);
    await Promise.race([
      done.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Job did not complete')), 3000);
      }),
    ]);
    await worker.stop();
    assert.equal((await send(auth)).status, 200);
    assert.equal(executions, 1);
    assert.deepEqual(store.jobs.counts(), { queued: 0, running: 0, dead_letter: 0 });
    assert.equal(service.search({ query: 'eventneedle' })[0].block_id, child.id);
    assert.equal(service.search({ query: 'outdatedneedle' }).length, 0);
  } finally {
    clearTimeout(timer);
    await worker.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('equal-time metadata edits between query and retrieval do not cache an obsolete fingerprint', async (t) => {
  const w = workspace(t);
  const page = w.page('Original');
  const { service } = w.start();
  await service.sync();
  page.properties.Name.title = rich('indexneedle');
  w.controls.beforePageRead = (remote) => {
    remote.properties.Name.title = rich('freshneedle');
    w.controls.beforePageRead = undefined;
  };
  await service.sync();
  assert.equal(service.search({ query: 'freshneedle' })[0].page_id, page.id);
  page.properties.Name.title = rich('indexneedle');
  assert.equal((await service.sync()).pagesUpdated, 1);
  assert.equal(service.search({ query: 'indexneedle' })[0].page_id, page.id);
  assert.deepEqual(service.search({ query: 'freshneedle' }), []);
});

test('an older in-flight network snapshot cannot resurrect a page another cache connection just tombstoned', async (t) => {
  const w = workspace(t),
    page = w.page('Interview');
  w.block(page, 'paragraph', { rich_text: rich('confidentialneedle') });
  const old = w.start();
  await old.service.sync();
  const current = w.start({ concurrent: true });
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  w.controls.afterBlockRead = async (id) => {
    assert.equal(id, page.id);
    w.controls.afterBlockRead = undefined;
    arrived.resolve();
    await release.promise;
  };
  const pendingRead = old.service.sync({ page_id: page.id });
  try {
    await arrived.promise;
    w.denied.add(page.id);
    const result = await current.service.sync({ page_id: page.id });
    assert.equal(result.pagesArchivedTombstoned, 1);
  } finally {
    release.resolve();
    await pendingRead;
  }
  assert.equal(old.store.getPage(page.id).source.status, 'archived');
  assert.deepEqual(current.service.search({ query: 'confidentialneedle' }), []);
  await assert.rejects(old.service.getPage(page.id), /archived|accessible/i);
});

test('re-enabling a removed source requires revalidation before its earlier contents become visible', async (t) => {
  const w = workspace(t, { extras: 1 });
  const stale = w.page('revokedneedle', w.ids[1], instant(-120_000));
  const alive = w.page('verifiedneedle', w.ids[1], epoch);
  await w.start().service.sync();
  const disabled = w.start({ extraDataSourceIds: [] });
  assert.deepEqual(disabled.service.search({ query: 'revokedneedle' }), []);
  w.denied.add(stale.id);
  const rebound = w.start();
  assert.deepEqual(rebound.service.search({ query: 'revokedneedle' }), []);
  await rebound.service.sync();
  assert.deepEqual(rebound.service.search({ query: 'revokedneedle' }), []);
  assert.equal(rebound.service.search({ query: 'verifiedneedle' })[0].page_id, alive.id);
});
