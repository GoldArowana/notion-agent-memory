import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as immediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SYNC_JOBS_SCHEMA, SyncJobs } from '../dist/storage/sync-jobs.js';
import { SyncScheduler, runSyncJob } from '../dist/sync/scheduler.js';

const start = Date.parse('2026-11-29T00:00:00Z');
function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const db = new DatabaseSync(':memory:');
  db.exec(SYNC_JOBS_SCHEMA);
  const jobs = new SyncJobs(db);
  t.after(() => db.close());
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await immediate();
  }
  return { db, jobs, tick };
}

test('wake drains at most three jobs, heartbeats active work, and shutdown leaves the rest durable', async (t) => {
  const { jobs, tick } = setup(t);
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const seen = [];
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    runJob: async (job) => {
      seen.push(job);
      await gate;
    },
  });
  for (let i = 0; i < 5; i++) jobs.enqueue({ job_type: 'sync_page', target_id: randomUUID() });
  await tick(1000);
  assert.equal(seen.length, 0);
  scheduler.start();
  for (let i = 0; i < 6; i++) scheduler.wake();
  await tick(1);
  assert.equal(seen.length, 3);
  assert.deepEqual(jobs.counts(), { queued: 2, running: 3, dead_letter: 0 });
  let stopped = false;
  const stop = scheduler.stop().then(() => {
    stopped = true;
  });
  scheduler.wake();
  for (let i = 0; i < 7; i++) await tick(10_000);
  assert.equal(jobs.recoverExpired(), 0);
  assert.equal(stopped, false);
  finish();
  await stop;
  assert.deepEqual(jobs.counts(), { queued: 2, running: 0, dead_letter: 0 });
  scheduler.start();
  await tick(1);
  await scheduler.stop();
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen.map((job) => job.job_id)).size, 5);
});

test('webhook-only workers wake immediately and retry with the queue backoff without a new event', async (t) => {
  const { jobs, tick } = setup(t);
  const attempts = [];
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    runJob: async (job) => {
      attempts.push([job.attempts, Date.now()]);
      if (job.attempts < 3) throw Error('Notion unavailable');
    },
  });
  scheduler.start();
  await tick(1);
  jobs.enqueueEvent(randomUUID(), [
    { job_type: 'sync_page', target_id: randomUUID(), priority: 100 },
  ]);
  scheduler.wake();
  await tick(1);
  assert.equal(attempts.length, 1);
  await tick(500);
  assert.equal(attempts.length, 1);
  await tick(501);
  assert.equal(attempts.length, 2);
  await tick(1500);
  assert.equal(attempts.length, 2);
  await tick(501);
  await scheduler.stop();
  assert.deepEqual(
    attempts.map((a) => a[0]),
    [1, 2, 3],
  );
  assert.deepEqual(jobs.counts(), { queued: 0, running: 0, dead_letter: 0 });
});

test('periodic scans are per source; inventories respect persisted full-scan times and their slower cadence', async (t) => {
  const { jobs, tick } = setup(t);
  const first = randomUUID(),
    second = randomUUID();
  const records = [
    { data_source_id: first, last_full_reconcile_at: null },
    { data_source_id: second, last_full_reconcile_at: new Date(start).toISOString() },
  ];
  const runs = [];
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => records,
    intervalSeconds: 60,
    runJob: async (job) => {
      runs.push([job.job_type, job.target_id]);
    },
  });
  scheduler.start();
  await tick(1);
  await tick(1);
  assert.equal(runs.length, 3);
  const ofType = (type) =>
    runs
      .filter(([kind]) => kind === type)
      .map(([, id]) => id)
      .sort();
  assert.deepEqual(ofType('incremental_sweep'), [first, second].sort());
  assert.deepEqual(ofType('tombstone_reconcile'), [first]);
  await tick(60_000);
  assert.equal(ofType('incremental_sweep').length, 4);
  assert.deepEqual(ofType('tombstone_reconcile'), [first]);
  await tick(3_600_000);
  await tick(1);
  assert.equal(ofType('tombstone_reconcile').length, 3);
  await scheduler.stop();
});

test('a page notification gets a worker while a backlog of slow source sweeps is running', async (t) => {
  const { jobs, tick } = setup(t);
  const scans = Promise.withResolvers();
  const seen = [];
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    runJob: async (job) => {
      seen.push(job.job_type);
      if (job.job_type !== 'sync_page') await scans.promise;
    },
  });
  for (let i = 0; i < 5; i++)
    jobs.enqueue({ job_type: 'incremental_sweep', target_id: randomUUID() });
  scheduler.start();
  await tick(1);
  assert.deepEqual(seen, ['incremental_sweep', 'incremental_sweep']);
  jobs.enqueueEvent(randomUUID(), [
    { job_type: 'sync_page', target_id: randomUUID(), priority: 100 },
  ]);
  scheduler.wake();
  await tick(1);
  assert.deepEqual(seen, ['incremental_sweep', 'incremental_sweep', 'sync_page']);
  const stop = scheduler.stop();
  scans.resolve();
  await stop;
  assert.equal(jobs.counts().queued, 3);
});

test('worker dispatch targets one page or source and forwards the minimum revision for delayed page reads', async () => {
  const id = randomUUID(),
    seen = [];
  const engine = {
    sync: async (args, minimum) => {
      seen.push([args, minimum]);
    },
  };
  for (const job_type of ['sync_page', 'incremental_sweep', 'tombstone_reconcile']) {
    await runSyncJob(engine, { target_id: id, job_type, payload: { in_trash: true } });
  }
  const edited = new Date(start).toISOString();
  await runSyncJob(engine, {
    target_id: id,
    job_type: 'sync_page',
    payload: { minimum_edited_time: edited },
  });
  assert.deepEqual(seen, [
    [{ page_id: id }, undefined],
    [{ mode: 'incremental', data_source_id: id }, undefined],
    [{ mode: 'tombstone_sweep', data_source_id: id }, undefined],
    [{ page_id: id }, edited],
  ]);
});

test('only a capable scheduler spends attempts on mirrored media and analysis reserves a page-event lane', async (t) => {
  const { db, jobs, tick } = setup(t);
  const ds = randomUUID(),
    page = randomUUID();
  db.exec(`CREATE TABLE media_assets(block_id TEXT PRIMARY KEY,page_id TEXT,modality TEXT,blob_sha256 TEXT);
    CREATE TABLE sources(page_id TEXT PRIMARY KEY,data_source_id TEXT,status TEXT);
    CREATE TEMP TABLE active_data_sources(data_source_id TEXT PRIMARY KEY);`);
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(ds);
  db.prepare("INSERT INTO sources VALUES(?,?,'active')").run(page, ds);
  for (const modality of ['image', 'pdf', 'video', 'audio']) {
    const block = randomUUID();
    db.prepare('INSERT INTO media_assets VALUES(?,?,?,?)').run(block, page, modality, 'digest');
    jobs.enqueueAnalysisInTransaction(block);
  }
  const inactive = new SyncScheduler({
    jobs,
    dataSources: () => [],
    runJob: () => assert.fail('unconfigured worker consumed AI job'),
  });
  inactive.start();
  await tick(10001);
  await inactive.stop();
  assert.deepEqual(jobs.counts(), { queued: 4, running: 0, dead_letter: 0 });
  const gate = Promise.withResolvers(),
    dispatched = [];
  const sync = { sync: async ({ page_id }) => dispatched.push(page_id) };
  const analyze = async (id, job) => {
    assert.equal(job.target_id, id);
    assert.ok(job.lease_token);
    dispatched.push('analyze');
    await gate.promise;
  };
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    analysisCapabilities: { vision: true, asr: false },
    runJob: (job) => runSyncJob(sync, job, undefined, analyze),
  });
  scheduler.start();
  await tick(1);
  assert.deepEqual(dispatched, ['analyze', 'analyze']);
  jobs.enqueue({ job_type: 'sync_page', target_id: page, priority: 100 });
  scheduler.wake();
  await tick(1);
  assert.deepEqual(dispatched, ['analyze', 'analyze', page]);
  gate.resolve();
  await tick(1);
  await tick(1);
  await scheduler.stop();
  assert.deepEqual(jobs.counts(), { queued: 1, running: 0, dead_letter: 0 });
});

test('embedding admission follows the current profile, preserves a page slot and dispatches the lease', async (t) => {
  const { db, jobs, tick } = setup(t);
  const source = randomUUID();
  db.exec(`CREATE TABLE sources(page_id TEXT PRIMARY KEY,data_source_id TEXT,status TEXT);
    CREATE TEMP TABLE active_data_sources(data_source_id TEXT PRIMARY KEY);
    CREATE TABLE content_chunks(page_id TEXT,content_text TEXT);`);
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(source);
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    db.prepare("INSERT INTO sources VALUES(?,?,'active')").run(id, source);
    db.prepare("INSERT INTO content_chunks VALUES(?,'text')").run(id);
    jobs.enqueue({ job_type: 'embed_chunks', target_id: id });
  }
  let enabled = false;
  const gate = Promise.withResolvers(),
    seen = [];
  const engine = { sync: async () => seen.push('sync_page') };
  const embed = async (id, job) => {
    assert.equal(id, job.target_id);
    assert.ok(job.lease_token);
    seen.push(job.job_type);
    await gate.promise;
  };
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    embeddingEnabled: () => enabled,
    runJob: (job) => runSyncJob(engine, job, undefined, undefined, embed),
  });
  scheduler.start();
  await tick(5100);
  assert.equal(db.prepare('SELECT sum(attempts) AS n FROM sync_jobs').get().n, 0);
  enabled = true;
  scheduler.wake();
  await tick(1);
  assert.deepEqual(seen, ['embed_chunks', 'embed_chunks']);
  enabled = false;
  jobs.enqueue({ job_type: 'sync_page', target_id: randomUUID() });
  scheduler.wake();
  await tick(1);
  assert.deepEqual(seen, ['embed_chunks', 'embed_chunks', 'sync_page']);
  gate.resolve();
  await tick(1);
  await scheduler.stop();
  assert.deepEqual(jobs.counts(), { queued: 1, running: 0, dead_letter: 0 });
});

test('a sleeping webhook worker notices externally queued mirrors and reserves a lane for page sync', async (t) => {
  const { jobs, tick } = setup(t);
  const transfers = Promise.withResolvers(),
    seen = [];
  const engine = { sync: async ({ page_id }) => seen.push(['sync_page', page_id]) };
  const mirror = async (id, job) => {
    assert.equal(job.target_id, id);
    assert.ok(job.lease_token);
    seen.push([job.job_type, id]);
    await transfers.promise;
  };
  const scheduler = new SyncScheduler({
    jobs,
    dataSources: () => [],
    runJob: (job) => runSyncJob(engine, job, mirror),
  });
  scheduler.start();
  await tick(1);
  const work = Array.from({ length: 3 }, () => randomUUID());
  for (const id of work) jobs.enqueue({ job_type: 'mirror_asset', target_id: id });
  // An unrelated foreground sync in another process cannot directly wake this worker.
  await tick(5000);
  assert.deepEqual(
    seen.map(([type]) => type),
    ['mirror_asset', 'mirror_asset'],
  );
  const pageId = randomUUID();
  jobs.enqueueEvent(randomUUID(), [{ job_type: 'sync_page', target_id: pageId, priority: 100 }]);
  scheduler.wake();
  await tick(1);
  assert.deepEqual(seen.at(-1), ['sync_page', pageId]);
  assert.deepEqual(jobs.counts(), { queued: 1, running: 2, dead_letter: 0 });
  transfers.resolve();
  await tick(1);
  await tick(1);
  await scheduler.stop();
  assert.deepEqual(jobs.counts(), { queued: 0, running: 0, dead_letter: 0 });
});
