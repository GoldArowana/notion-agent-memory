import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  SyncJobs,
  SYNC_JOBS_SCHEMA,
  SYNC_JOBS_SCHEMA_V3,
  JOB_LEASE_MS,
  migrateMirrorJobs,
  migrateAnalysisJobs,
  migrateEmbeddingJobs,
  runWithLease,
} from '../dist/storage/sync-jobs.js';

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

function embeddingFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SYNC_JOBS_SCHEMA_V3);
  migrateMirrorJobs(db);
  migrateAnalysisJobs(db);
  db.exec(`CREATE TABLE content_chunks(chunk_id TEXT PRIMARY KEY,page_id TEXT,content_hash TEXT,content_text TEXT,heading_path TEXT);
    CREATE TABLE sources(page_id TEXT PRIMARY KEY,data_source_id TEXT,status TEXT);
    CREATE TEMP TABLE active_data_sources(data_source_id TEXT PRIMARY KEY);
    CREATE TABLE sync_state(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE media_assets(block_id TEXT PRIMARY KEY);
    CREATE TRIGGER retire_deleted_analysis AFTER DELETE ON media_assets BEGIN
      UPDATE sync_jobs SET status='completed' WHERE job_type='analyze_asset' AND target_id=OLD.block_id AND status='queued'; END;`);
  db.prepare("INSERT INTO sources VALUES(?,?,'active')").run(page, source);
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(source);
  let now = Date.now() + 3000;
  const jobs = new SyncJobs(db, () => now);
  const migrate = () => {
    db.exec('BEGIN IMMEDIATE');
    migrateEmbeddingJobs(db);
    db.exec('COMMIT');
  };
  const enable = () =>
    db.exec(
      "INSERT INTO sync_state VALUES('embedding_profile','profile'),('embedding_generation','gen-1')",
    );
  const chunk = (id, text, pageId = page) =>
    db.prepare('INSERT INTO content_chunks VALUES(?,?,?,?,NULL)').run(id, pageId, text, text);
  return {
    db,
    jobs,
    migrate,
    enable,
    chunk,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('v6 migration preserves leases, receipts and media retirement; only new embedding inputs queue work', (t) => {
  const { db, jobs, migrate, enable, chunk } = embeddingFixture(t);
  const work = [{ job_type: 'sync_page', target_id: page, payload: { revision: 7 } }];
  jobs.enqueueEvent('preserve', work);
  const lease = jobs.claim();
  assert.throws(() => jobs.enqueue({ job_type: 'embed_chunks', target_id: page }));
  const before = db.prepare('SELECT * FROM sync_jobs').get();
  migrate();
  assert.deepEqual(db.prepare('SELECT * FROM sync_jobs').get(), before);
  assert.equal(jobs.enqueueEvent('preserve', work), false);
  assert.ok(jobs.complete(lease));
  jobs.enqueueAnalysisInTransaction(page);
  db.prepare('INSERT INTO media_assets VALUES(?)').run(page);
  db.exec('DELETE FROM media_assets');
  assert.deepEqual(jobs.counts(), { queued: 0, running: 0, dead_letter: 0 });
  chunk('before-provider', 'existing');
  enable();
  chunk('blank', '\t\n\u3000');
  assert.equal(jobs.counts().queued, 0);
  jobs.requestEmbeddings([page]);
  chunk('new', 'added');
  assert.equal(jobs.counts().queued, 1);
  assert.equal(jobs.claim(), null);
  assert.equal(
    jobs.claimEmbedding({}, () => false),
    null,
  );
  assert.equal(jobs.claimEmbedding({ data_source_id: randomUUID() }), null);
  const claim = jobs.claimEmbedding({ page_id: page, data_source_id: source });
  assert.equal(claim.target_id, page);
  const followup = () =>
    db.prepare('SELECT needs_followup FROM sync_jobs WHERE job_id=?').get(claim.job_id)
      .needs_followup;
  db.exec("UPDATE content_chunks SET content_hash=content_hash,heading_path='renamed'");
  jobs.requestEmbeddings([page]);
  assert.equal(followup(), 0);
  db.exec(
    "UPDATE content_chunks SET content_text='edited',content_hash='edited' WHERE chunk_id='new'",
  );
  assert.equal(followup(), 1);
  assert.ok(jobs.complete(claim));
  const next = jobs.claimEmbedding();
  assert.equal(next.job_id, claim.job_id);
  assert.notEqual(next.lease_token, claim.lease_token);
  assert.equal(jobs.complete(claim), false);
  jobs.requestEmbeddings([page], true);
  assert.equal(followup(), 1);
  db.exec("DELETE FROM content_chunks WHERE chunk_id <> 'blank'");
  assert.equal(followup(), 0);
  assert.ok(jobs.complete(next));
  assert.deepEqual(jobs.counts(), { queued: 0, running: 0, dead_letter: 0 });
});

test('embedding retries respect source scope, backoff and terminal failures until input changes or a user retries', (t) => {
  const { db, jobs, migrate, enable, chunk, advance } = embeddingFixture(t);
  migrate();
  enable();
  const hidden = randomUUID();
  db.prepare("INSERT INTO sources VALUES(?,?,'active')").run(hidden, randomUUID());
  chunk('hidden', 'private', hidden);
  assert.equal(jobs.claimEmbedding({ page_id: hidden }), null);
  assert.equal(jobs.nextDelayMs(false, undefined, true), null);
  chunk('active', 'hello');
  for (let i = 1; i <= 5; i++) {
    const claim = jobs.claim(false, undefined, () => true);
    assert.equal(claim.target_id, page);
    assert.equal(claim.attempts, i);
    assert.ok(jobs.fail(claim, Error('raw provider content')));
    jobs.requestEmbeddings([page]);
    assert.equal(jobs.claimEmbedding(), null);
    advance(1000 * 2 ** (i - 1));
  }
  assert.deepEqual(jobs.counts(), { queued: 1, running: 0, dead_letter: 1 });
  assert.equal(
    db.prepare("SELECT last_error FROM sync_jobs WHERE status='dead_letter'").get().last_error,
    'Chunk embedding failed',
  );
  jobs.requestEmbeddings([page], true);
  const retry = jobs.claimEmbedding();
  assert.equal(retry.attempts, 1);
  assert.ok(jobs.complete(retry));
  db.exec(
    "UPDATE content_chunks SET content_hash='updated',content_text='updated' WHERE chunk_id='active'",
  );
  assert.equal(jobs.claimEmbedding().target_id, page);
  assert.equal(
    db.prepare('SELECT attempts FROM sync_jobs WHERE target_id=?').get(hidden).attempts,
    0,
  );
});

test('startup after a profile switch recovers prior dead letters and schedules a follow-up behind an old lease', (t) => {
  const { db, jobs, migrate, enable, chunk, advance } = embeddingFixture(t);
  migrate();
  enable();
  chunk('dead', 'text');
  for (let i = 0; i < 5; i++) {
    assert.ok(jobs.fail(jobs.claimEmbedding(), Error('old backend failed')));
    advance(16000);
  }
  const other = randomUUID();
  db.prepare("INSERT INTO sources VALUES(?,?,'active')").run(other, source);
  chunk('leased', 'other', other);
  const old = jobs.claimEmbedding();
  // Activation committed in a previous process, whose seed pass never ran.
  db.exec("UPDATE sync_state SET value='gen-2' WHERE key='embedding_generation'");
  jobs.requestEmbeddings([page, other]);
  const recovered = jobs.claimEmbedding();
  assert.equal(recovered.target_id, page);
  assert.equal(recovered.attempts, 1);
  assert.deepEqual(recovered.payload, { generation: 'gen-2' });
  assert.ok(jobs.complete(recovered));
  assert.ok(jobs.complete(old));
  const followup = jobs.claimEmbedding();
  assert.equal(followup.target_id, other);
  assert.deepEqual(followup.payload, { generation: 'gen-2' });
  jobs.requestEmbeddings([other]);
  assert.ok(jobs.complete(followup));
  assert.equal(jobs.claimEmbedding(), null);
});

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

test('v4 preserves v3 leases, payloads, indexes and webhook receipts when adding mirror jobs', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SYNC_JOBS_SCHEMA_V3);
  const jobs = new SyncJobs(db);
  assert.throws(() => jobs.enqueue({ job_type: 'mirror_asset', target_id: page }));
  jobs.enqueueEvent('received', [
    { job_type: 'sync_page', target_id: page, payload: { revision: 7 } },
  ]);
  const claim = jobs.claim();
  jobs.enqueue({ job_type: 'tombstone_reconcile', target_id: source });
  const rows = () => db.prepare('SELECT * FROM sync_jobs ORDER BY job_id').all();
  const indexes = () =>
    db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name='sync_jobs' ORDER BY name",
      )
      .all();
  const before = rows(),
    keys = indexes();
  db.exec('BEGIN IMMEDIATE');
  migrateMirrorJobs(db);
  db.exec('COMMIT');
  assert.deepEqual(rows(), before);
  assert.deepEqual(indexes(), keys);
  assert.equal(jobs.enqueueEvent('received', []), false);
  assert.equal(jobs.renew(claim), true);
  assert.equal(jobs.complete(claim), true);
  jobs.enqueue({ job_type: 'mirror_asset', target_id: page });
  assert.equal(jobs.claimMirror(page).target_id, page);
  assert.equal(jobs.claim().job_type, 'tombstone_reconcile');
});

test('v5 introduces analysis jobs without disturbing a live mirror lease or webhook deduplication', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SYNC_JOBS_SCHEMA_V3);
  migrateMirrorJobs(db);
  const jobs = new SyncJobs(db);
  jobs.enqueueEvent('received', [{ job_type: 'mirror_asset', target_id: page }]);
  const lease = jobs.claimMirror();
  assert.throws(() => jobs.enqueueAnalysisInTransaction(page));
  const rows = () => db.prepare('SELECT * FROM sync_jobs').all();
  const before = rows();
  db.exec('BEGIN IMMEDIATE');
  migrateAnalysisJobs(db);
  db.exec('COMMIT');
  assert.deepEqual(rows(), before);
  assert.equal(jobs.enqueueEvent('received', []), false);
  assert.ok(jobs.complete(lease));
  const id = jobs.enqueueAnalysisInTransaction(page, true);
  assert.equal(jobs.claim(), null); // AI is opt-in.
  assert.equal(db.prepare('SELECT attempts FROM sync_jobs WHERE job_id=?').get(id).attempts, 0);
});

test('AI claims respect active source, binding, modality and caller intent across workers', (t) => {
  const first = setup(t).open();
  const { db, jobs: seed } = first;
  const other = randomUUID();
  db.exec(`CREATE TEMP TABLE active_data_sources(data_source_id TEXT PRIMARY KEY);
    CREATE TABLE sources(page_id TEXT PRIMARY KEY,data_source_id TEXT,status TEXT);
    CREATE TABLE media_assets(block_id TEXT PRIMARY KEY,page_id TEXT,modality TEXT,blob_sha256 TEXT,
      mirror_eligible INTEGER DEFAULT 0,hosting_type TEXT DEFAULT 'external',processing_status TEXT DEFAULT 'pending_ai');`);
  db.prepare("INSERT INTO sources VALUES(?,?,'active'),(?,?,'active')").run(
    page,
    source,
    other,
    other,
  );
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(source);
  let now = 100_000;
  const jobs = new SyncJobs(db, () => now, { mirrorExternalMedia: true });
  const enqueue = (modality, pageId = page, sha = 'digest') => {
    const id = randomUUID();
    db.prepare(
      'INSERT INTO media_assets(block_id,page_id,modality,blob_sha256) VALUES(?,?,?,?)',
    ).run(id, pageId, modality, sha);
    jobs.enqueueAnalysisInTransaction(id);
    return id;
  };
  const audio = enqueue('audio'),
    image = enqueue('image'),
    video = enqueue('video'),
    pdf = enqueue('pdf');
  const hidden = enqueue('image', other),
    unbound = enqueue('image', page, null),
    file = enqueue('file');
  const state = (id) =>
    db
      .prepare(
        'SELECT * FROM sync_jobs WHERE target_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      )
      .get(id);
  const vision = { vision: true, asr: false },
    asr = { vision: false, asr: true };
  assert.equal(jobs.claim(), null);
  assert.equal(jobs.nextDelayMs(), null);
  assert.equal(jobs.claimAnalysis({ vision: false, asr: false }), null);
  for (const id of [audio, hidden, unbound, file]) {
    assert.equal(jobs.claimTargetAnalysis(id, vision), null);
    assert.equal(state(id).attempts, 0);
  }
  // Authorization to force inference or write to Notion is never a durable job setting.
  seed.enqueueEvent('caller', [
    {
      job_type: 'analyze_asset',
      target_id: image,
      payload: { force_reanalyze: true, writeback_to_notion: true },
    },
  ]);
  assert.equal(state(image).payload_json, '{}');
  const img = jobs.claimTargetAnalysis(image, vision);
  assert.equal(img.target_id, image);
  assert.deepEqual(img.payload, {});
  assert.equal(jobs.claimTargetAnalysis(image, vision), null);
  assert.ok(jobs.complete(img));
  assert.ok(jobs.complete(jobs.claimAnalysis(vision, { blockId: pdf, pageId: page })));
  const v = jobs.claimAnalysis(asr, { blockId: video });
  assert.ok(jobs.complete(v));
  assert.equal(jobs.claimAnalysis(asr, { blockId: audio, pageId: other }), null);
  const a = jobs.claim(false, asr);
  assert.equal(a.target_id, audio);
  assert.ok(jobs.fail(a, new Error('secret media and provider response')));
  assert.equal(state(audio).last_error, 'Asset analysis failed');
  assert.equal(jobs.claimAnalysis(asr), null);
  const manual = jobs.claimTargetAnalysis(audio, asr);
  assert.equal(manual.job_id, a.job_id);
  // Lost ACK after inference commit: retry reads the extraction cache and can finish enrichment.
  db.prepare("UPDATE media_assets SET processing_status='indexed' WHERE block_id=?").run(audio);
  now += JOB_LEASE_MS;
  assert.equal(jobs.recoverExpired(), 1);
  now += 2000;
  const replay = jobs.claimAnalysis(asr);
  assert.equal(replay.job_id, a.job_id);
  assert.ok(jobs.complete(replay));
  // A completed indexed binding can be explicitly reprocessed under a fresh lease.
  const force = jobs.claimTargetAnalysis(audio, asr);
  assert.notEqual(force.job_id, a.job_id);
  jobs.enqueueAnalysisInTransaction(audio, true);
  db.prepare("UPDATE sources SET status='archived' WHERE page_id=?").run(page);
  now += JOB_LEASE_MS;
  assert.equal(jobs.recoverExpired(), 1);
  assert.equal(state(audio).status, 'completed');
  assert.equal(jobs.claimTargetAnalysis(audio, asr), null);
});

test('manual and background mirror share a lease; a replaced binding schedules one followup', async (t) => {
  const f = setup(t),
    a = f.open(),
    b = f.open();
  a.db.exec('BEGIN IMMEDIATE');
  const id = a.jobs.enqueueMirrorInTransaction(page);
  a.db.exec('COMMIT');
  const lease = b.jobs.claim();
  assert.equal(lease.job_id, id);
  assert.equal(a.jobs.requestMirror(page), id);
  assert.equal(a.jobs.claimMirror(page), null);
  a.db.exec('BEGIN IMMEDIATE');
  a.jobs.enqueueMirrorInTransaction(page, true);
  a.db.exec('COMMIT');
  assert.equal(b.jobs.complete(lease), true);
  const current = a.jobs.claimMirror(page);
  assert.equal(current.job_id, id);
  assert.notEqual(current.lease_token, lease.lease_token);
  const signed = new Error('https://example.test/object?secret=test-secret');
  await assert.rejects(
    runWithLease(a.jobs, current, async () => {
      throw signed;
    }),
    signed,
  );
  const row = b.db
    .prepare('SELECT status,last_error,next_run_at FROM sync_jobs WHERE job_id=?')
    .get(id);
  assert.equal(row.status, 'queued');
  assert.equal(row.last_error, 'Asset mirror failed');
  assert.equal(b.jobs.claimMirror(), null);
  f.advance(1000);
  assert.equal(b.jobs.claimMirror(undefined, undefined, Date.parse(row.next_run_at) - 1), null);
  assert.equal(await runWithLease(b.jobs, b.jobs.claimMirror(), async () => 42), 42);
  assert.equal(b.jobs.counts().queued, 0);
});

test('a foreground claim and wake time respect active source, page, policy and current blob', (t) => {
  const { db, jobs: seed } = setup(t).open();
  db.exec(`CREATE TEMP TABLE active_data_sources(data_source_id TEXT PRIMARY KEY);
    CREATE TABLE sources(page_id TEXT PRIMARY KEY,data_source_id TEXT,status TEXT);
    CREATE TABLE media_assets(asset_id TEXT PRIMARY KEY,block_id TEXT UNIQUE,page_id TEXT,mirror_eligible INTEGER,blob_sha256 TEXT,hosting_type TEXT,modality TEXT DEFAULT 'image');`);
  const hidden = '297908d7-ac3e-4b1c-9292-b835fd5f2a03';
  db.prepare("INSERT INTO sources VALUES(?,?,'active'),(?,?,'active')").run(
    page,
    source,
    hidden,
    hidden,
  );
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(source);
  // Older caches can retain an asset ID distinct from the canonical queue target (block ID).
  db.prepare(
    "INSERT INTO media_assets(asset_id,block_id,page_id,mirror_eligible,blob_sha256,hosting_type) VALUES('legacy-asset-a',?,?,1,NULL,'notion_hosted'),('legacy-asset-b',?,?,1,NULL,'external')",
  ).run(page, page, hidden, hidden);
  let now = Date.parse('2026-11-29T08:00:00Z');
  const clock = () => now;
  const jobs = new SyncJobs(db, clock, { mirrorExternalMedia: true });
  assert.equal(jobs.requestMirror(hidden), null);
  seed.enqueue({ job_type: 'mirror_asset', target_id: hidden, priority: 100 });
  assert.equal(jobs.claim(), null);
  assert.equal(jobs.nextDelayMs(), null);
  seed.enqueue({ job_type: 'mirror_asset', target_id: page });
  assert.equal(jobs.claimMirror(undefined, hidden), null);
  assert.equal(jobs.claimMirror(hidden), null);
  assert.equal(jobs.claimMirror(undefined, page).target_id, page);
  db.prepare('INSERT INTO active_data_sources VALUES(?)').run(hidden);
  db.prepare("UPDATE media_assets SET blob_sha256='verified' WHERE block_id=?").run(hidden);
  assert.equal(jobs.requestMirror(hidden), null);
  assert.equal(jobs.claimMirror(), null);
  db.prepare('UPDATE media_assets SET blob_sha256=NULL,mirror_eligible=0 WHERE block_id=?').run(
    hidden,
  );
  assert.equal(jobs.claimMirror(), null);
  db.prepare('UPDATE media_assets SET mirror_eligible=1 WHERE block_id=?').run(hidden);
  const hostedOnly = new SyncJobs(db, clock, { mirrorExternalMedia: false });
  assert.equal(hostedOnly.requestMirror(hidden), null);
  assert.equal(hostedOnly.claimMirror(), null);
  assert.equal(jobs.claimMirror().target_id, hidden);

  // The upload and binding can commit immediately before the worker disappears.
  db.prepare("UPDATE media_assets SET blob_sha256='bound' WHERE block_id=?").run(hidden);
  now += JOB_LEASE_MS;
  assert.equal(hostedOnly.recoverExpired(), 2);
  const state = db.prepare(
    "SELECT status,last_error FROM sync_jobs WHERE job_type='mirror_asset' AND target_id=?",
  );
  assert.equal(state.get(hidden).status, 'completed');
  assert.equal(state.get(hidden).last_error, null);
  assert.equal(state.get(page).status, 'queued');

  // A content change during the next lease is superseded when its page is archived.
  now += 1000;
  const active = jobs.claimMirror(page);
  db.exec('BEGIN IMMEDIATE');
  jobs.enqueueMirrorInTransaction(page, true);
  db.prepare("UPDATE sources SET status='archived' WHERE page_id=?").run(page);
  db.exec('COMMIT');
  assert.equal(jobs.complete(active), true);
  assert.equal(state.get(page).status, 'completed');
  assert.equal(jobs.counts().queued, 0);
});
