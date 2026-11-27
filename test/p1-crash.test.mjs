import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../dist/local-store/store.js';
import { RequestArchive } from '../dist/write/request-archive.js';
import { authorityAction } from '../dist/write/authority.js';
import { recoverArchiveOnly, archiveOnlyOrdering } from '../dist/write/operator-recovery.js';
import { acquireOsLease } from '../dist/write/os-lock.js';
import { digest, MemoryError } from '../dist/domain/model.js';

const test = process.platform === 'linux' ? it : it.skip;
const origin = 'a'.repeat(64);
const config = {
  writes: true,
  writerAuthorityId: 'offline-authority',
  rootId: '11111111-1111-4111-8111-111111111111',
  dataSourceId: '22222222-2222-4222-8222-222222222222',
  ttlMs: 600000,
  binding: 'p1-offline',
};
const request = () => ({
  kind: 'create',
  operationId: randomUUID(),
  input: {
    title: 'P1 fixture',
    kind: 'fact',
    scope: 'offline',
    tags: [],
    source: 'synthetic',
    markdown: 'C:\\tmp\\file\r\n汉',
  },
});
const envelope = (r, action = 'execute', extra = {}) => ({
  protocol: 1,
  nonce: randomUUID(),
  originId: origin,
  authorityId: config.writerAuthorityId,
  rootId: config.rootId,
  dataSourceId: config.dataSourceId,
  action,
  expiresAt: Date.now() + 110000,
  request: r,
  ...extra,
});
const result = {
  id: '33333333-3333-4333-8333-333333333333',
  revision: 'b'.repeat(64),
  archived: false,
};
function source(remote) {
  return {
    calls: 0,
    async preflight() {},
    async reconcile() {
      return remote && existsSync(remote) ? JSON.parse(readFileSync(remote, 'utf8')) : null;
    },
    async execute() {
      this.calls++;
      if (remote) writeFileSync(remote, JSON.stringify(result), { flush: true });
      return result;
    },
    async inspectPending() {
      throw new MemoryError('UNCERTAIN', 'No pending page');
    },
    async operationTarget() {
      return null;
    },
  };
}
async function context(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-journal-')),
    path = join(dir, 'original.sqlite');
  const lease = await acquireOsLease(path + '.authority-flock', AbortSignal.timeout(10000));
  const store = new Store(path, config.binding, lease),
    archive = new RequestArchive(join(dir, 'requests'));
  t.after(() => {
    store.close();
    lease.release();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, path, store, archive };
}
function evidence(c, r) {
  return {
    reviewedBy: 'offline operator fixture',
    reviewedAt: '2026-10-26T00:00:00Z',
    originalDeviceClientInstanceJournalVerified: true,
    journalContinuityAndNoRowDeletionVerified: true,
    sourceOrdering: archiveOnlyOrdering,
    archiveFileHash: c.archive.fingerprint(r.operationId),
    requestHash: digest(r),
    originId: origin,
    journalBinding: config.binding,
  };
}

for (const phase of [
  'before-prepare-commit',
  'after-prepare-before-archive',
  'after-archive-before-dispatch',
  'after-mutation-before-complete',
  'after-complete',
]) {
  test(`SIGKILL ${phase}: durable prepare and no repeated mutation`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'p1-kill-')),
      path = join(dir, 'original.sqlite'),
      remote = join(dir, 'remote.json'),
      r = request();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const modules = Object.fromEntries(
      ['local-store/store', 'write/request-archive', 'write/authority', 'write/os-lock'].map(
        (p) => [p, new URL('../dist/' + p + '.js', import.meta.url).href],
      ),
    );
    const code = `import{Store}from${JSON.stringify(modules['local-store/store'])};import{RequestArchive}from${JSON.stringify(modules['write/request-archive'])};import{authorityAction}from${JSON.stringify(modules['write/authority'])};import{acquireOsLease}from${JSON.stringify(modules['write/os-lock'])};import{DatabaseSync}from'node:sqlite';import{writeFileSync}from'node:fs';const p=${JSON.stringify(path)},phase=${JSON.stringify(phase)},r=${JSON.stringify(r)},config=${JSON.stringify(config)};const kill=()=>process.kill(process.pid,'SIGKILL');const lease=await acquireOsLease(p+'.authority-flock',AbortSignal.timeout(10000));const s=new Store(p,config.binding,lease),a=new RequestArchive(${JSON.stringify(join(dir, 'requests'))});if(phase==='before-prepare-commit'){const original=DatabaseSync.prototype.exec;DatabaseSync.prototype.exec=function(sql){if(sql==='COMMIT')kill();return original.call(this,sql)}}if(phase==='after-prepare-before-archive')a.save=kill;if(phase==='after-archive-before-dispatch'){const save=a.save.bind(a);a.save=(...args)=>{save(...args);kill()}}if(phase==='after-complete'){const complete=s.complete.bind(s);s.complete=(...args)=>{complete(...args);kill()}}const f={async preflight(){},async reconcile(){return null},async execute(){writeFileSync(${JSON.stringify(remote)},JSON.stringify(${JSON.stringify(result)}),{flush:true});if(phase==='after-mutation-before-complete')kill();return ${JSON.stringify(result)}}};await authorityAction(${JSON.stringify(envelope(r))},config,s,f,a,AbortSignal.timeout(10000));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = '';
    child.stderr.on('data', (b) => (errors += b));
    const exit = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    assert.equal(exit.signal, 'SIGKILL', errors);
    const lease = await acquireOsLease(path + '.authority-flock', AbortSignal.timeout(10000));
    const store = new Store(path, config.binding, lease),
      archive = new RequestArchive(join(dir, 'requests')),
      f = source(remote);
    try {
      if (phase === 'before-prepare-commit') {
        assert.equal(store.operation(r.operationId), null);
        assert.equal(store.authorityRequest(r.operationId), null);
        await authorityAction(envelope(r), config, store, f, archive, AbortSignal.timeout(10000));
        assert.equal(f.calls, 1);
      } else {
        assert.deepEqual(store.authorityRequest(r.operationId), { request: r, originId: origin });
        if (phase.includes('mutation') || phase === 'after-complete') {
          const receipt = await authorityAction(
            envelope(r),
            config,
            store,
            f,
            archive,
            AbortSignal.timeout(10000),
          );
          assert.equal(receipt.revision, result.revision);
          assert.equal(store.operation(r.operationId).state, 'complete');
        } else {
          await assert.rejects(
            authorityAction(envelope(r), config, store, f, archive, AbortSignal.timeout(10000)),
            { code: 'UNCERTAIN' },
          );
          assert.equal(store.operation(r.operationId).state, 'pending');
        }
        assert.equal(f.calls, 0);
        assert.deepEqual(archive.read(r.operationId), r);
      }
    } finally {
      store.close();
      lease.release();
    }
  });
}

test('archive-only inspect reports local diagnosis even with no remote match; execute never prepares or mutates', async (t) => {
  const c = await context(t),
    r = request(),
    f = source();
  c.archive.save(r, origin);
  const inspected = await authorityAction(
    envelope(r, 'inspect'),
    config,
    c.store,
    f,
    c.archive,
    AbortSignal.timeout(10000),
  );
  assert.equal(inspected.journalState, 'archive-only');
  assert.equal(inspected.inspectionError, 'UNCERTAIN');
  assert.equal(inspected.recoveryRequired, true);
  await assert.rejects(
    authorityAction(envelope(r), config, c.store, f, c.archive, AbortSignal.timeout(10000)),
    { code: 'UNCERTAIN' },
  );
  await assert.rejects(
    authorityAction(
      envelope(r, 'finalize', { pendingRevision: 'c'.repeat(64) }),
      config,
      c.store,
      f,
      c.archive,
      AbortSignal.timeout(10000),
    ),
    { code: 'CONFIG' },
  );
  assert.equal(c.store.operation(r.operationId), null);
  assert.equal(f.calls, 0);
});

test('archive-only operator recovery strictly binds evidence and remains uncertain without replay', async (t) => {
  const c = await context(t),
    r = request(),
    f = source();
  c.archive.save(r, origin);
  const e = evidence(c, r);
  for (const changed of [
    { archiveFileHash: '0'.repeat(64) },
    { originId: 'b'.repeat(64) },
    { requestHash: '0'.repeat(64) },
    { journalBinding: 'other' },
    { journalContinuityAndNoRowDeletionVerified: false },
    { sourceOrdering: { ...archiveOnlyOrdering, ordering: 'Notion-no-match' } },
  ])
    assert.throws(
      () => recoverArchiveOnly(c.store, c.archive, r, origin, config.binding, { ...e, ...changed }),
      { code: 'CONFLICT' },
    );
  assert.deepEqual(recoverArchiveOnly(c.store, c.archive, r, origin, config.binding, e), {
    journalState: 'uncertain',
    replayAllowed: false,
  });
  assert.throws(() => recoverArchiveOnly(c.store, c.archive, r, origin, config.binding, e), {
    code: 'CONFLICT',
  });
  await assert.rejects(
    authorityAction(envelope(r), config, c.store, f, c.archive, AbortSignal.timeout(10000)),
    { code: 'UNCERTAIN' },
  );
  assert.equal(f.calls, 0);
  const db = new DatabaseSync(c.path, { readOnly: true });
  try {
    assert.deepEqual(
      JSON.parse(
        db.prepare('SELECT value FROM meta WHERE key=?').get('authority-recovery:' + r.operationId)
          .value,
      ),
      e,
    );
  } finally {
    db.close();
  }
});

it('operator recovery refuses an ordinary local cache without original authority flock', () => {
  const s = new Store(':memory:', config.binding);
  try {
    assert.throws(() => s.assertAuthorityRecoveryContext(config.binding), { code: 'STORAGE' });
  } finally {
    s.close();
  }
});

for (const state of ['pending', 'uncertain', 'rejected', 'complete'])
  test(`legacy ${state} journal remains compatible and preserves outcome`, async (t) => {
    const c = await context(t),
      r = request(),
      f = source();
    c.archive.save(r, origin);
    c.store.begin(r.operationId, digest(r));
    if (state === 'uncertain') c.store.uncertain(r.operationId);
    if (state === 'rejected')
      c.store.reject(r.operationId, { code: 'CONFLICT', message: 'Original rejection' });
    if (state === 'complete') c.store.complete(r.operationId, result);
    if (state === 'complete')
      assert.equal(
        (
          await authorityAction(
            envelope(r),
            config,
            c.store,
            f,
            c.archive,
            AbortSignal.timeout(10000),
          )
        ).revision,
        result.revision,
      );
    else
      await assert.rejects(
        authorityAction(envelope(r), config, c.store, f, c.archive, AbortSignal.timeout(10000)),
        { code: state === 'rejected' ? 'CONFLICT' : 'UNCERTAIN' },
      );
    assert.equal(c.store.operation(r.operationId).state, state);
    assert.equal(c.store.authorityRequest(r.operationId), null);
    assert.equal(f.calls, 0);
  });

for (const missingReceipt of [false, true])
  test(`reconcile preserves authority rejected terminal state (missing receipt=${missingReceipt})`, async (t) => {
    const c = await context(t),
      r = request();
    c.archive.save(r, origin);
    c.store.begin(r.operationId, digest(r));
    c.store.reject(r.operationId, { code: 'ACCESS', message: 'Original authority rejection' });
    if (missingReceipt) {
      const db = new DatabaseSync(c.path);
      db.prepare('UPDATE operations SET result=NULL WHERE id=?').run(r.operationId);
      db.close();
    }
    const before = c.store.operation(r.operationId);
    let reconciles = 0,
      mutations = 0;
    const f = {
      async reconcile() {
        reconciles++;
        return result;
      },
      async execute() {
        mutations++;
        return result;
      },
    };
    await assert.rejects(
      authorityAction(
        envelope(r, 'reconcile'),
        config,
        c.store,
        f,
        c.archive,
        AbortSignal.timeout(10000),
      ),
      {
        code: missingReceipt ? 'STORAGE' : 'ACCESS',
        message: missingReceipt
          ? 'Authority rejection receipt is missing.'
          : 'Original authority rejection',
        mutationStarted: false,
      },
    );
    assert.deepEqual(c.store.operation(r.operationId), before);
    assert.equal(reconciles, 0);
    assert.equal(mutations, 0);
  });

test('atomic prepare conflicts on UUID, origin and payload; unchanged receipt survives retries', async (t) => {
  const c = await context(t),
    r = request(),
    f = source();
  const first = await authorityAction(
    envelope(r),
    config,
    c.store,
    f,
    c.archive,
    AbortSignal.timeout(10000),
  );
  assert.deepEqual(
    await authorityAction(envelope(r), config, c.store, f, c.archive, AbortSignal.timeout(10000)),
    first,
  );
  await assert.rejects(
    authorityAction(
      envelope(r, 'execute', { originId: 'b'.repeat(64) }),
      config,
      c.store,
      f,
      c.archive,
      AbortSignal.timeout(10000),
    ),
    { code: 'CONFLICT' },
  );
  await assert.rejects(
    authorityAction(
      envelope({ ...r, input: { ...r.input, markdown: 'different' } }),
      config,
      c.store,
      f,
      c.archive,
      AbortSignal.timeout(10000),
    ),
    { code: 'CONFLICT' },
  );
  assert.throws(() => c.store.prepareAuthority(r, origin), { code: 'CONFLICT' });
  assert.equal(f.calls, 1);
});

test('schema-1 additive prepare rolls back transaction on failure and remains old-SQL compatible', async (t) => {
  const c = await context(t),
    r = request();
  const db = new DatabaseSync(c.path);
  try {
    db.exec(
      "CREATE TRIGGER fail_prepare BEFORE INSERT ON authority_requests BEGIN SELECT RAISE(ABORT, 'injected prepare failure'); END;",
    );
    assert.throws(() => c.store.prepareAuthority(r, origin));
    assert.equal(c.store.operation(r.operationId), null);
    db.exec('DROP TRIGGER fail_prepare');
    c.store.prepareAuthority(r, origin);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(
      db.prepare('SELECT hash,state,result FROM operations WHERE id=?').get(r.operationId).state,
      'pending',
    );
    assert.equal(
      db.prepare('SELECT value FROM meta WHERE key=?').get('binding').value,
      config.binding,
    );
  } finally {
    db.close();
  }
});

test('operator-adopted uncertain finalizes only an explicitly inspected original revision and never executes', async (t) => {
  const c = await context(t),
    r = request(),
    f = source();
  c.archive.save(r, origin);
  recoverArchiveOnly(c.store, c.archive, r, origin, config.binding, evidence(c, r));
  let finalized = 0;
  f.inspectPending = async () => ({
    canFinalize: true,
    pendingRevision: 'c'.repeat(64),
    reason: 'exact-original-raw-container',
  });
  f.finalizePending = async (original, revision) => {
    assert.deepEqual(original, r);
    if (revision !== 'c'.repeat(64)) throw new MemoryError('CONFLICT', 'changed');
    finalized++;
    return result;
  };
  await assert.rejects(
    authorityAction(
      envelope(r, 'finalize', { pendingRevision: 'd'.repeat(64) }),
      config,
      c.store,
      f,
      c.archive,
      AbortSignal.timeout(10000),
    ),
    { code: 'CONFLICT' },
  );
  const inspected = await authorityAction(
    envelope(r, 'inspect'),
    config,
    c.store,
    f,
    c.archive,
    AbortSignal.timeout(10000),
  );
  const receipt = await authorityAction(
    envelope(r, 'finalize', { pendingRevision: inspected.pendingRevision }),
    config,
    c.store,
    f,
    c.archive,
    AbortSignal.timeout(10000),
  );
  assert.deepEqual(
    await authorityAction(
      envelope(r, 'finalize', { pendingRevision: inspected.pendingRevision }),
      config,
      c.store,
      f,
      c.archive,
      AbortSignal.timeout(10000),
    ),
    receipt,
  );
  assert.equal(finalized, 1);
  assert.equal(f.calls, 0);
});

it('actual frozen .8 Store/Writer safely read new preparation and refuse pending replay on rollback', async (t) => {
  const { Store: OldStore } = await import('./fixtures/legacy-v8-store.mjs');
  const { Writer: OldWriter } = await import('./fixtures/legacy-v8-writer.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p1-v8-rollback-')),
    path = join(dir, 'original.sqlite'),
    r = request();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let s = new Store(path, config.binding);
  s.prepareAuthority(r, origin);
  s.close();
  const old = new OldStore(path, config.binding),
    f = source();
  try {
    const writer = new OldWriter(old, { invalidate() {}, beginWrite() {}, endWrite() {} }, f);
    await assert.rejects(writer.write(r), { code: 'UNCERTAIN' });
    assert.equal(f.calls, 0);
    old.complete(r.operationId, result);
    assert.deepEqual(await writer.write(r), result);
  } finally {
    old.close();
  }
  s = new Store(path, config.binding);
  try {
    assert.deepEqual(s.authorityRequest(r.operationId), { request: r, originId: origin });
    assert.deepEqual(s.operation(r.operationId).result, result);
  } finally {
    s.close();
  }
});

test('archive-only with exact remote pending body still requires operator adoption before finalization', async (t) => {
  const c = await context(t),
    r = request(),
    f = source();
  c.archive.save(r, origin);
  f.inspectPending = async () => ({
    canFinalize: true,
    pendingRevision: 'c'.repeat(64),
    reason: 'exact-original-raw-container',
  });
  const inspected = await authorityAction(
    envelope(r, 'inspect'),
    config,
    c.store,
    f,
    c.archive,
    AbortSignal.timeout(10000),
  );
  assert.equal(inspected.journalState, 'archive-only');
  assert.equal(inspected.canFinalize, false);
  assert.equal(inspected.pendingRevision, 'c'.repeat(64));
  assert.equal(c.store.operation(r.operationId), null);
});
