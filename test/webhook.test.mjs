import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWebhookHandler, verificationTokenFile } from '../dist/sync/webhook-receiver.js';
import { SyncJobs, SYNC_JOBS_SCHEMA } from '../dist/storage/sync-jobs.js';

const secret = 'fixture-notion-signature-token';
const sourceA = randomUUID();
const sourceB = randomUUID();
const pageId = randomUUID();
function pageEvent(type = 'page.content_updated', source = sourceA) {
  return {
    id: randomUUID(),
    type,
    entity: { type: 'page', id: pageId },
    data: { parent: { type: 'data_source', id: source } },
    workspace_name: '鐮旂┒',
  };
}
function signature(body) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

async function receiver(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(SYNC_JOBS_SCHEMA);
  const jobs = new SyncJobs(db);
  const server = createServer(
    createWebhookHandler({
      jobs,
      dataSourceIds: [sourceA, sourceB],
      secret,
      ...options,
    }),
  );
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/webhooks/notion';
  return {
    db,
    url,
    async send(body, mac = signature(body)) {
      const headers = { 'Content-Type': 'application/json' };
      if (mac !== null) headers['X-Notion-Signature'] = mac;
      const res = await fetch(url, { method: 'POST', body, headers });
      return { status: res.status, body: await res.text() };
    },
  };
}

test('raw-byte HMAC authenticates the exact delivery, commits one durable receipt, and wakes once', async (t) => {
  let wakes = 0;
  const h = await receiver(t, { onJobsQueued: () => wakes++ });
  const msg = pageEvent();
  const wire = Buffer.from(JSON.stringify(msg, null, 2) + '\n');
  for (const invalid of [
    null,
    'sha256=1234',
    signature(JSON.stringify(msg)),
    signature('different body'),
  ]) {
    assert.equal((await h.send(wire, invalid)).status, 401);
  }
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 0);
  assert.equal((await h.send(wire)).status, 200);
  assert.equal((await h.send(JSON.stringify({ ...msg, attempt_number: 2 }))).status, 200);
  assert.equal(wakes, 1);
  const [job] = h.db.prepare('SELECT * FROM sync_jobs').all();
  assert.equal(job.target_id, pageId);
  assert.equal(job.job_type, 'sync_page');
  assert.equal(job.status, 'queued');
  assert.ok(job.priority > 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_webhook_events').get().n, 1);
});

test('moves sweep the cached owner and the registered destination; a late deletion only schedules verification', async (t) => {
  const h = await receiver(t, { sourceForPage: () => sourceA });
  assert.equal((await h.send(JSON.stringify(pageEvent('page.moved', sourceB)))).status, 200);
  const grouped = h.db.prepare('SELECT job_type,target_id FROM sync_jobs').all();
  assert.deepEqual(
    grouped
      .filter((j) => j.job_type === 'tombstone_reconcile')
      .map((j) => j.target_id)
      .sort(),
    [sourceA, sourceB].sort(),
  );
  assert.ok(grouped.some((j) => j.job_type === 'sync_page' && j.target_id === pageId));
  const deleted = pageEvent('page.deleted', sourceA);
  assert.equal((await h.send(JSON.stringify(deleted))).status, 200);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 3);
});

test('page event routing supports all subscribed changes, ignores unrelated deliveries and rejects malformed entities', async (t) => {
  const h = await receiver(t);
  const one = pageEvent('page.created');
  assert.equal((await h.send(JSON.stringify({ ...one, type: 'comment.created' }))).status, 204);
  assert.equal(
    (await h.send(JSON.stringify({ ...one, entity: { type: 'block', id: pageId } }))).status,
    400,
  );
  assert.equal((await h.send(JSON.stringify({ ...one, id: 'invalid uuid' }))).status, 400);
  assert.equal((await h.send(JSON.stringify(pageEvent('page.created', randomUUID())))).status, 204);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 0);
  for (const type of [
    'page.created',
    'page.properties_updated',
    'page.undeleted',
    'page.permissions_updated',
  ]) {
    assert.equal((await h.send(JSON.stringify(pageEvent(type)))).status, 200);
  }
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_webhook_events').get().n, 4);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 1);
});

test('unsigned setup can save one candidate token but cannot install a signing key or enqueue a job', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'notion-handshake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'subscription-token');
  const opts = { secret: undefined, onVerificationToken: verificationTokenFile(path) };
  const h = await receiver(t, opts);
  const token = JSON.stringify({ verification_token: secret });
  const noSink = await receiver(t, { secret: undefined });
  assert.equal((await noSink.send(token, null)).status, 503);
  assert.equal(
    (await h.send(JSON.stringify({ ...pageEvent(), verification_token: secret }), null)).status,
    401,
  );
  const responses = await Promise.all([h.send(token, null), h.send(token, null)]);
  assert.ok(responses.every((r) => r.status === 200 && r.body === ''));
  assert.equal(await readFile(path, 'utf8'), secret);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  const newToken = JSON.stringify({ verification_token: 'different' });
  assert.equal((await h.send(newToken, null)).status, 409);
  assert.equal((await h.send(JSON.stringify(pageEvent()))).status, 401);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 0);
  await assert.rejects(verificationTokenFile(path)('different'), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), secret);
  const configured = await receiver(t);
  assert.equal((await configured.send(token, null)).status, 401);
});

test('unknown paths and malformed bodies leave the queue alone', async (t) => {
  const h = await receiver(t);
  assert.equal((await fetch(h.url, { method: 'GET' })).status, 405);
  assert.equal((await fetch(h.url + '/else', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await h.send('{oops')).status, 400);
  assert.equal((await h.send(Buffer.from([0xff]))).status, 400);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_webhook_events').get().n, 0);
});

test('oversized fixed-length and chunked uploads deliver an empty 413 while data is still in flight', async (t) => {
  const h = await receiver(t);
  const body = Buffer.alloc(2 * 1024 * 1024 + 1, 120);
  const mac = signature(body);
  const chunked = () =>
    new Promise((resolve, reject) => {
      const req = request(
        h.url,
        { method: 'POST', headers: { 'x-notion-signature': mac } },
        (res) => {
          res.on('error', reject);
          res.once('end', () => resolve(res.statusCode));
          res.resume();
        },
      );
      req.on('error', reject);
      req.write(body.subarray(0, 5000));
      req.end(body.subarray(5000));
    });
  const [fixedStatus, chunkStatus] = await Promise.all([h.send(body, mac), chunked()]);
  assert.deepEqual(fixedStatus, { status: 413, body: '' });
  assert.equal(chunkStatus, 413);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_webhook_events').get().n, 0);
});

test('rejecting an unfinished upload closes it within the grace period without waiting for the sender', async (t) => {
  const h = await receiver(t);
  const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(h.url).port) });
  const signal = AbortSignal.timeout(5000);
  try {
    await once(socket, 'connect', { signal });
    let response = '';
    socket.on('data', (chunk) => {
      response += chunk.toString('ascii');
    });
    const end = once(socket, 'end', { signal });
    socket.write(
      'POST /webhooks/notion HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2097152\r\nX-Notion-Signature: ' +
        signature('') +
        '\r\n\r\n',
    );
    // Deliberately do not send the promised bytes or signal EOF.
    await end;
    assert.match(response, /^HTTP\/1\.1 413 /);
    assert.match(response, /\r\nContent-Length: 0\r\n/i);
    assert.ok(response.endsWith('\r\n\r\n'));
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 0);
  } finally {
    socket.destroy();
  }
});

test('a failed inbox transaction is retried with the same event ID and no premature acknowledgement', async (t) => {
  let wakes = 0;
  const h = await receiver(t, { onJobsQueued: () => wakes++ });
  const raw = JSON.stringify(pageEvent('page.deleted'));
  h.db.exec(
    "CREATE TRIGGER reject_sweep BEFORE INSERT ON sync_jobs WHEN NEW.job_type='tombstone_reconcile' BEGIN SELECT RAISE(ABORT, 'queue busy'); END",
  );
  assert.equal((await h.send(raw)).status, 503);
  assert.equal(wakes, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_webhook_events').get().n, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 0);
  h.db.exec('DROP TRIGGER reject_sweep');
  assert.equal((await h.send(raw)).status, 200);
  assert.equal(wakes, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs').get().n, 2);
});
