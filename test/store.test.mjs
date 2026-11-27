import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/local-store/store.js';
import { Reader } from '../dist/read/service.js';
import { tokens } from '../dist/local-store/tokenize.js';
const memory = (id, title = '共享记忆', markdown = '中文检索与 SQLite cache', tags = []) => ({
  id,
  title,
  markdown,
  tags,
  scope: 'personal',
  source: 'synthetic',
  kind: 'fact',
  revision: id,
  updatedAt: '2026-01-01T00:00:00Z',
});
function setup(t) {
  const store = new Store(':memory:', 'synthetic');
  t.after(() => store.close());
  return store;
}

test('Chinese bigrams, mixed language, exact two-character queries and weighted title/tag ranking', (t) => {
  const s = setup(t);
  s.publish(
    [
      memory('body', '其他', '工作记忆'),
      memory('tag', '其他', '无关', ['记忆']),
      memory('title', '记忆', '无关'),
      memory('mixed', 'SQLite 中文', '持久缓存'),
    ],
    10,
  );
  assert.deepEqual(
    s.search('记忆', 10).map((x) => x.id),
    ['title', 'tag', 'body'],
  );
  assert.equal(s.search('sqlite 中文', 10)[0].id, 'mixed');
  assert.equal(s.search('" OR *', 10).length, 0);
  assert.equal(s.search('记忆', 10, 'team').length, 0);
  assert.deepEqual(tokens('中文API 测试'), ['中文', 'api', '测试']);
});
test('atomic replacement rolls back both body and index; successful replacement removes old rows', (t) => {
  const s = setup(t);
  s.publish([memory('a')], 1);
  assert.throws(() => s.publish([memory('b', '新内容'), memory('b', '重复')], 2));
  assert.equal(s.status().lastSuccessfulRefresh, 1);
  assert.equal(s.search('记忆', 10)[0].id, 'a');
  assert.equal(s.get('b'), null);
  s.publish([memory('c', '新内容')], 3);
  assert.equal(s.get('a'), null);
  assert.equal(s.search('记忆', 10).length, 0);
});
test('binding mismatch fails closed; durable journal survives cache rebuild and reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-test-'));
  const path = join(dir, 'cache.sqlite');
  try {
    let s = new Store(path, 'one');
    s.begin('op', 'hash');
    s.uncertain('op');
    s.publish([memory('a')], 1);
    s.rebuild();
    s.close();
    assert.throws(() => new Store(path, 'two'), /different source/);
    s = new Store(path, 'one');
    assert.equal(s.operation('op').state, 'uncertain');
    assert.equal(s.all().length, 0);
    assert.equal(s.status().invalidated, true);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('TTL is measured from success; failures never serve expired content', async (t) => {
  const s = setup(t);
  let now = 1;
  let calls = 0;
  let fail = false;
  const r = new Reader(
    s,
    {
      async snapshot() {
        calls++;
        if (fail) throw new Error('sensitive token');
        return [memory('a')];
      },
    },
    600000,
    () => now,
  );
  await r.get('a');
  now = 600000;
  await r.get('a');
  assert.equal(calls, 1);
  now = 600001;
  fail = true;
  await assert.rejects(r.get('a'));
  assert.equal(r.status().stale, true);
  assert.equal(r.status().error, 'REMOTE');
  assert.equal(r.status().lastSuccessfulRefresh, 1);
  fail = false;
  await r.get('a');
  assert.equal(r.status().stale, false);
});
test('singleflight: cancelled waiter does not cancel other readers; all waiters cancel upstream', async (t) => {
  const s = setup(t);
  let release;
  let calls = 0;
  const r = new Reader(s, {
    snapshot(previous, signal) {
      calls++;
      return new Promise((resolve, reject) => {
        release = () => resolve([memory('a')]);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const ac = new AbortController();
  const first = r.get('a', ac.signal);
  const second = r.get('a');
  ac.abort();
  await assert.rejects(first);
  await Promise.resolve();
  release();
  await second;
  assert.equal(calls, 1);
  r.invalidate();
  const bc = new AbortController();
  const third = r.get('a', bc.signal);
  bc.abort();
  await assert.rejects(third);
  await r.quiesce();
  assert.equal(r.status().stale, true);
});
test('new refresh callers wait for a cancelled snapshot to settle and can cancel while waiting', async (t) => {
  const s = setup(t);
  const started = Promise.withResolvers();
  const finishCleanup = Promise.withResolvers();
  let calls = 0;
  const r = new Reader(s, {
    async snapshot(_previous, signal) {
      if (++calls === 1) {
        started.resolve(signal);
        await finishCleanup.promise;
        return [memory('abandoned')];
      }
      return [memory('replacement')];
    },
  });
  const first = new AbortController();
  const abandoned = r.refresh(first.signal);
  const upstream = await started.promise;
  first.abort();
  await assert.rejects(abandoned, { code: 'CANCELLED' });
  assert.equal(upstream.aborted, true);

  const survivor = Promise.all([r.refresh(), r.refresh()]);
  const leaving = new AbortController();
  const waiting = r.refresh(leaving.signal);
  leaving.abort();
  try {
    await assert.rejects(waiting, { code: 'CANCELLED' });
    assert.equal(calls, 1, 'replacement waits until the old snapshot is settled');
  } finally {
    finishCleanup.resolve();
    await survivor;
  }
  assert.equal(calls, 2, 'both remaining callers share the replacement snapshot');
  assert.equal(s.status().snapshotVersion, 1);
  assert.equal(s.get('abandoned'), null);
  assert.equal(s.get('replacement').id, 'replacement');
});
test('write invalidation prevents an older in-flight snapshot from publishing', async (t) => {
  const s = setup(t);
  let release;
  const r = new Reader(s, {
    snapshot: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const promise = r.refresh();
  await Promise.resolve();
  r.invalidate();
  release([memory('a')]);
  await assert.rejects(promise);
  assert.equal(s.status().snapshotVersion, 0);
});

// Independent review regression cases.
test('mixed scripts split in either direction without whitespace', () => {
  assert.deepEqual(tokens('SQLite中文缓存2026API'), ['sqlite', '中文', '文缓', '缓存', '2026api']);
});
test('synchronous snapshot failure clears singleflight and allows retry', async (t) => {
  const s = setup(t);
  let calls = 0;
  const r = new Reader(s, {
    snapshot() {
      calls++;
      throw Error('synthetic');
    },
  });
  await assert.rejects(r.refresh());
  await assert.rejects(r.refresh());
  assert.equal(calls, 2);
  assert.equal(r.status().refreshing, false);
});
test('invalidation between fresh check and return forces refresh', async (t) => {
  const s = setup(t);
  s.publish([memory('a', '旧内容')], Date.now());
  const r = new Reader(s, {
    async snapshot() {
      return [memory('a', '新内容')];
    },
  });
  const pending = r.get('a');
  r.invalidate();
  const result = await pending;
  assert.equal(result.memory.title, '新内容');
  assert.equal(result.status.stale, false);
});

test('a file cache permits one owner and rejects competing processes until close', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-lock-')),
    path = join(dir, 'cache.sqlite');
  try {
    const first = new Store(path, 'one');
    assert.throws(() => new Store(path, 'one'), { code: 'STORAGE' });
    first.close();
    const second = new Store(path, 'one');
    second.close();
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('equivalent UUID forms resolve to the same cached memory', (t) => {
  const s = setup(t),
    id = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  s.publish([memory(id)], 1);
  assert.equal(s.get(id.replaceAll('-', '').toLowerCase()).id, id);
});

for (const [kind, createLink] of [
  ['symlink', symlinkSync],
  ['hardlink', linkSync],
])
  test(`a cache file ${kind} cannot bypass the owner lock`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-links-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'cache.sqlite');
    const alias = join(dir, 'alias.sqlite');
    const first = new Store(path, 'one');
    try {
      try {
        createLink(path, alias);
      } catch (error) {
        if (
          kind === 'symlink' &&
          process.platform === 'win32' &&
          ['EPERM', 'EACCES'].includes(error.code)
        ) {
          t.skip('Windows file symlink creation requires privileges');
          return;
        }
        throw error;
      }
      assert.throws(() => new Store(alias, 'one'), { code: 'STORAGE' });
    } finally {
      first.close();
    }
  });

test('future and unrecognized SQLite schemas are rejected without altering user data', () => {
  for (const future of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'memory-schema-')),
      path = join(dir, 'cache.sqlite');
    try {
      const raw = new DatabaseSync(path);
      raw.exec(
        "CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES('preserve');" +
          (future ? 'PRAGMA user_version=2;' : ''),
      );
      raw.close();
      assert.throws(() => new Store(path, 'one'), { code: 'STORAGE' });
      const check = new DatabaseSync(path);
      assert.equal(check.prepare('SELECT value FROM unrelated').get().value, 'preserve');
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
