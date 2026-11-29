import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { SyncJobs, SYNC_JOBS_SCHEMA, JOB_LEASE_MS } from '../dist/storage/sync-jobs.js';

const page = '4f58bc92-83f6-4674-9f00-66d0b7ca772d';
const source = 'c96341be-7949-4f5c-8f4f-da7e421a661b';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-jobs-'));
  const path = join(dir, 'v3.sqlite');
  const openDbs = new Set();
  let time = Date.parse('2026-11-29T08:00:00Z');
  t.after(() => {
    for (const db of openDbs) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL');
    if (!openDbs.size && !db.prepare("SELECT name FROM sqlite_schema WHERE name='sync_jobs'").get())
      db.exec(SYNC_JOBS_SCHEMA);
    openDbs.add(db);
    return {
      jobs: new SyncJobs(db, () => time),
      db,
      close() {
        db.close();
        openDbs.delete(db);
      },
    };
  }
  const advance = (delta) => {
    time += delta;
  };
  return { open, advance, path };
}

test('webhook event and fan-out commit together, replay is deduplicated after reopening', (t) => {
  const fixture = setup(t);
  const first = fixture.open();
  const work = {
    job_type: 'sync_page',
    target_id: page.toUpperCase(),
    priority: 100,
    payload: { event: 'change' },
  };
  assert.throws(() => first.jobs.enqueueEvent('event', [work, { ...work, target_id: 'invalid' }]));
  assert.equal(first.jobs.counts().queued, 0);
  first.jobs.enqueue({ job_type: 'incremental_sweep', target_id: source, priority: 0 });
  assert.equal(
    first.jobs.enqueueEvent('event', [
      work,
      { job_type: 'tombstone_reconcile', target_id: source, priority: 10 },
    ]),
    true,
  );
  first.close();
  const { jobs } = fixture.open();
  assert.equal(jobs.enqueueEvent('event', [work]), false);
  assert.deepEqual(jobs.counts(), { queued: 3, running: 0, dead_letter: 0 });
  const head = jobs.claim();
  assert.equal(head.target_id, page);
  assert.equal(head.attempts, 1);
  assert.deepEqual(head.payload, { event: 'change' });
  assert.equal(jobs.claim().job_type, 'tombstone_reconcile');
});

test('overlapping processes reserve independent targets; a notification during a lease is delivered again', (t) => {
  const { open, advance } = setup(t);
  const { jobs: first } = open();
  const work = { job_type: 'sync_page', target_id: page, payload: { generation: 1 } };
  const id = first.enqueue(work);
  const lease = first.claim();
  const { jobs: second } = open();
  assert.equal(second.claim(), null);
  assert.equal(second.nextDelayMs(), JOB_LEASE_MS);
  assert.equal(second.enqueue(work), id);
  assert.equal(
    second.enqueueEvent('new-change', [{ ...work, priority: 12, payload: { generation: 2 } }]),
    true,
  );
  assert.equal(
    second.enqueueEvent('newer-change', [{ ...work, priority: 15, payload: { generation: 3 } }]),
    true,
  );
  assert.equal(second.claim(), null);
  advance(JOB_LEASE_MS - 1);
  assert.equal(first.renew(lease), true);
  advance(2);
  assert.equal(second.recoverExpired(), 0);
  assert.equal(first.complete(lease), true);
  assert.equal(second.nextDelayMs(), 0);
  const next = second.claim();
  assert.equal(next.job_id, id);
  assert.notEqual(next.lease_token, lease.lease_token);
  assert.equal(next.priority, 15);
  assert.equal(next.attempts, 1);
  assert.deepEqual(next.payload, { generation: 3 });
  assert.equal(first.complete(lease), false);
  assert.equal(first.fail(lease, 'late failure'), false);
  assert.equal(first.renew(lease), false);
  // Periodic enqueue calls during execution coalesce into the current sweep.
  assert.equal(second.enqueue(work), id);
  assert.equal(second.complete(next), true);
  assert.equal(second.nextDelayMs(), null);
});

test('startup and polling recover only expired leases, back off and dead-letter the fifth attempt', (t) => {
  const f = setup(t);
  let owner = f.open();
  owner.jobs.enqueue({ job_type: 'sync_page', target_id: page });
  for (let i = 1; i <= 5; i++) {
    const lease = owner.jobs.claim();
    assert.equal(lease.attempts, i);
    if (i % 2) {
      f.advance(JOB_LEASE_MS);
      assert.equal(owner.jobs.renew(lease), false);
      owner.close();
      owner = f.open();
      assert.equal(owner.jobs.complete(lease), false);
      assert.equal(owner.jobs.fail(lease, 'late'), false);
    } else {
      assert.equal(owner.jobs.fail(lease, new Error('remote temporarily unavailable')), true);
    }
    if (i < 5) {
      assert.equal(owner.jobs.nextDelayMs(), 1000 * 2 ** (i - 1));
      assert.equal(owner.jobs.claim(), null);
      f.advance(1000 * 2 ** (i - 1));
    }
  }
  assert.equal(owner.jobs.claim(), null);
  assert.deepEqual(owner.jobs.counts(), { queued: 0, running: 0, dead_letter: 1 });
  assert.equal(
    owner.db.prepare('SELECT last_error FROM sync_jobs').get().last_error,
    'Worker lease expired',
  );
});

test('a notification arriving during final attempt survives its dead-letter receipt', (t) => {
  const { open, advance } = setup(t);
  const { jobs, db } = open();
  const work = { job_type: 'incremental_sweep', target_id: source };
  const original = jobs.enqueue(work);
  for (let i = 1; i <= 5; i++) {
    const lease = jobs.claim();
    if (i === 5) jobs.enqueueEvent('newer', [{ ...work, payload: { authoritative: true } }]);
    jobs.fail(lease, 'temporary');
    advance(1000 * 2 ** (i - 1));
  }
  const followup = jobs.claim();
  assert.notEqual(followup.job_id, original);
  assert.equal(followup.attempts, 1);
  assert.deepEqual(followup.payload, { authoritative: true });
  assert.equal(jobs.complete(followup), true);
  assert.equal(jobs.enqueueEvent('newer', [work]), false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_jobs').get().n, 2);
  assert.equal(jobs.counts().dead_letter, 1);
});

test('two simultaneous worker connections cannot acquire the same job', async (t) => {
  const { open, path } = setup(t);
  const { jobs } = open();
  const id = jobs.enqueue({ job_type: 'sync_page', target_id: page });
  const clock = Date.parse('2026-11-29T08:00:00Z');
  const script = `
    import { workerData, parentPort } from 'node:worker_threads';
    import { DatabaseSync } from 'node:sqlite';
    const {SyncJobs} = await import(workerData.module);
    const db = new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout=5000');
    const jobs = new SyncJobs(db, () => workerData.clock);
    parentPort.once('message', () => {
      try { parentPort.postMessage(jobs.claim()?.job_id ?? null); }
      finally { db.close(); }
    });
    parentPort.postMessage('ready');
  `;
  const workers = [0, 1].map(
    () =>
      new Worker(new URL('data:text/javascript,' + encodeURIComponent(script)), {
        workerData: {
          module: new URL('../dist/storage/sync-jobs.js', import.meta.url).href,
          path,
          clock,
        },
      }),
  );
  try {
    await Promise.all(workers.map((w) => once(w, 'message')));
    const claimed = workers.map((w) => once(w, 'message'));
    for (const w of workers) w.postMessage('claim');
    const ids = (await Promise.all(claimed)).flat().filter(Boolean);
    assert.deepEqual(ids, [id]);
    assert.equal(jobs.counts().running, 1);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
});
