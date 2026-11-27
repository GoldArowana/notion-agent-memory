import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../dist/local-store/store.js';
import { Writer } from '../dist/write/service.js';
import { RequestArchive } from '../dist/write/request-archive.js';
import { authorityAction } from '../dist/write/authority.js';
import { acquireOsLease } from '../dist/write/os-lock.js';
import { digest, MemoryError } from '../dist/domain/model.js';

const test = process.platform === 'linux' ? nodeTest : nodeTest.skip;
const origin = 'a'.repeat(64);
const config = {
  writes: true,
  writerAuthorityId: 'offline-terminal-authority',
  rootId: '11111111-1111-4111-8111-111111111111',
  dataSourceId: '22222222-2222-4222-8222-222222222222',
  ttlMs: 600000,
  binding: 'offline-terminal',
};
const result = {
  id: '33333333-3333-4333-8333-333333333333',
  revision: 'b'.repeat(64),
  archived: false,
};
const rejection = { code: 'ACCESS', message: 'Original terminal rejection' };
const signal = () => AbortSignal.timeout(10000);
async function context(t, state, missingReceipt) {
  const dir = mkdtempSync(join(tmpdir(), 'terminal-state-'));
  const path = join(dir, 'original.sqlite');
  const lease = await acquireOsLease(path + '.authority-flock', signal());
  const store = new Store(path, config.binding, lease);
  const archive = new RequestArchive(join(dir, 'requests'));
  t.after(() => {
    store.close();
    lease.release();
    rmSync(dir, { recursive: true, force: true });
  });
  const request = {
    kind: 'create',
    operationId: randomUUID(),
    input: {
      title: 'Synthetic terminal fixture',
      kind: 'fact',
      scope: 'offline',
      tags: [],
      source: 'offline fixture',
      markdown: 'Original UTF-8 汉字 C:\\tmp\\file',
    },
  };
  store.prepareAuthority(request, origin);
  archive.save(request, origin);
  if (state === 'rejected') store.reject(request.operationId, rejection);
  if (state === 'complete') store.complete(request.operationId, result);
  if (state === 'uncertain') store.uncertain(request.operationId);
  if (missingReceipt) {
    const db = new DatabaseSync(path);
    db.prepare('UPDATE operations SET result=NULL WHERE id=?').run(request.operationId);
    db.close();
  }
  const logical = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return {
        rows: db.prepare('SELECT id,hash,state,result FROM operations ORDER BY id').all(),
        prepared: db
          .prepare('SELECT id,origin,hash,payload FROM authority_requests ORDER BY id')
          .all(),
        binding: db.prepare("SELECT value FROM meta WHERE key='binding'").get(),
        archive: archive.fingerprint(request.operationId),
      };
    } finally {
      db.close();
    }
  };
  const before = logical();
  assert.equal(before.rows[0].hash, digest(request));
  const mutations = [];
  for (const name of ['begin', 'prepareAuthority', 'complete', 'reject', 'uncertain']) {
    const original = store[name].bind(store);
    store[name] = (...args) => {
      mutations.push(name);
      return original(...args);
    };
  }
  const calls = [];
  const source = Object.fromEntries(
    [
      'reconcile',
      'execute',
      'preflight',
      'finalizePending',
      'inspectPending',
      'operationTarget',
    ].map((name) => [
      name,
      async () => {
        calls.push(name);
        return result;
      },
    ]),
  );
  const readerCalls = [];
  const reader = Object.fromEntries(
    ['invalidate', 'beginWrite', 'endWrite'].map((name) => [name, () => readerCalls.push(name)]),
  );
  return {
    store,
    archive,
    request,
    logical,
    before,
    mutations,
    source,
    calls,
    reader,
    readerCalls,
  };
}
const envelope = (request, action) => ({
  protocol: 1,
  nonce: randomUUID(),
  originId: origin,
  authorityId: config.writerAuthorityId,
  rootId: config.rootId,
  dataSourceId: config.dataSourceId,
  action,
  expiresAt: Date.now() + 110000,
  request,
  pendingRevision: 'c'.repeat(64),
});
function unchanged(c) {
  assert.deepEqual(c.calls, [], 'No remote source entrance is permitted');
  assert.deepEqual(c.mutations, [], 'No local operation transition is permitted');
  assert.deepEqual(c.readerCalls, [], 'No cache invalidation/write scope is permitted');
  assert.deepEqual(
    c.logical(),
    c.before,
    'ID/hash/state/receipt/origin/payload/binding stay unchanged',
  );
}
for (const missingReceipt of [false, true]) {
  test(`Writer rejected is terminal with successful fake source (missing receipt=${missingReceipt})`, async (t) => {
    const c = await context(t, 'rejected', missingReceipt);
    const writer = new Writer(c.store, c.reader, c.source, () => c.mutations.push('prepare'));
    await assert.rejects(writer.write(c.request, signal()), {
      code: missingReceipt ? 'STORAGE' : rejection.code,
      message: missingReceipt ? 'Operation rejection receipt is missing.' : rejection.message,
      mutationStarted: false,
    });
    await writer.quiesce();
    unchanged(c);
  });
  for (const action of ['execute', 'reconcile', 'finalize']) {
    test(`authority ${action} rejected is terminal with successful fake source (missing receipt=${missingReceipt})`, async (t) => {
      const c = await context(t, 'rejected', missingReceipt);
      const execution = { mutationStarted: false };
      await assert.rejects(
        authorityAction(
          envelope(c.request, action),
          config,
          c.store,
          c.source,
          c.archive,
          signal(),
          execution,
        ),
        {
          code: missingReceipt ? 'STORAGE' : rejection.code,
          message: missingReceipt ? 'Authority rejection receipt is missing.' : rejection.message,
          mutationStarted: false,
        },
      );
      assert.equal(execution.mutationStarted, false);
      unchanged(c);
    });
  }
}
for (const entrance of ['Writer', 'execute', 'reconcile', 'finalize']) {
  test(`${entrance} completed row without receipt fails closed before successful fake source`, async (t) => {
    const c = await context(t, 'complete', true);
    const execution = { mutationStarted: false };
    await assert.rejects(
      entrance === 'Writer'
        ? new Writer(c.store, c.reader, c.source).write(c.request, signal())
        : authorityAction(
            envelope(c.request, entrance),
            config,
            c.store,
            c.source,
            c.archive,
            signal(),
            execution,
          ),
      { code: 'STORAGE', mutationStarted: false },
    );
    assert.equal(execution.mutationStarted, false);
    unchanged(c);
  });
}
for (const state of ['rejected', 'complete']) {
  test(`inspect remains diagnostic for ${state} row without receipt`, async (t) => {
    const c = await context(t, state, true);
    const execution = { mutationStarted: false };
    const inspected = await authorityAction(
      envelope(c.request, 'inspect'),
      config,
      c.store,
      c.source,
      c.archive,
      signal(),
      execution,
    );
    assert.equal(inspected.journalState, state);
    assert.deepEqual(c.calls, ['inspectPending']);
    assert.equal(execution.mutationStarted, false);
    assert.deepEqual(c.mutations, []);
    assert.deepEqual(c.logical(), c.before);
  });
}
for (const code of ['CONFIG', 'CONFLICT', 'REMOTE', 'CANCELLED', 'TIMEOUT', 'UNKNOWN']) {
  test(`Writer preserves uncertain row on reconcile ${code}; no terminal proof is inferred`, async (t) => {
    const c = await context(t, 'uncertain', false);
    const error = new MemoryError(code, 'Synthetic reconcile failure', false);
    c.source.reconcile = async () => {
      c.calls.push('reconcile');
      throw error;
    };
    await assert.rejects(
      new Writer(c.store, c.reader, c.source).write(c.request, signal()),
      (e) => e === error,
    );
    assert.deepEqual(c.calls, ['reconcile']);
    assert.deepEqual(c.mutations, []);
    assert.deepEqual(c.readerCalls, []);
    assert.deepEqual(c.logical(), c.before);
  });
}
