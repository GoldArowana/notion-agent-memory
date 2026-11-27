import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../dist/config.js';
import { Store } from '../dist/local-store/store.js';
import { Reader } from '../dist/read/service.js';
import { Writer } from '../dist/write/service.js';
import { safeError, digest } from '../dist/domain/model.js';

test('configuration fails closed; safe errors never echo unknown messages', () => {
  for (const env of [
    { NOTION_TOKEN: 'synthetic-value' },
    { MEMORY_TTL_SECONDS: 'NaN' },
    { MEMORY_TTL_SECONDS: '0' },
    { MEMORY_TRANSPORT: 'http' },
    { MEMORY_ENABLE_WRITES: 'yes' },
    { MEMORY_CACHE_PATH: 'relative' },
  ])
    assert.throws(() => loadConfig(env));
  assert.equal(loadConfig({}).writes, false);
  assert.equal(safeError(new Error('Bearer sensitive')).message.includes('sensitive'), false);
  assert.equal(digest({ a: 1, b: 2 }), digest({ b: 2, a: 1 }));
});
const request = {
  operationId: 'op1',
  kind: 'create',
  input: {
    title: 'Title',
    kind: 'fact',
    scope: 'personal',
    source: 'synthetic',
    tags: [],
    markdown: 'Text',
  },
};
function setup(t, source) {
  const store = new Store(':memory:', 'test');
  t.after(() => store.close());
  const reader = new Reader(store, {
    async snapshot() {
      return [];
    },
  });
  return { store, writer: new Writer(store, reader, source), reader };
}
test('timeout after remote acceptance is reconciled without duplicate mutation', async (t) => {
  let writes = 0;
  let accepted = false;
  const result = { id: 'a', revision: 'rev', archived: false };
  const { writer, store } = setup(t, {
    async reconcile() {
      return accepted ? result : null;
    },
    async execute() {
      writes++;
      accepted = true;
      throw Error('network timeout');
    },
  });
  assert.deepEqual(await writer.write(request), result);
  assert.deepEqual(await writer.write(request), result);
  assert.equal(writes, 1);
  assert.equal(store.operation('op1').state, 'complete');
  await assert.rejects(
    writer.write({ ...request, input: { ...request.input, title: 'Changed' } }),
    { code: 'CONFLICT' },
  );
});
test('uncertain writes remain blocked across retries, rebuilds, and cancellation', async (t) => {
  let writes = 0;
  const { writer, store } = setup(t, {
    async reconcile() {
      return null;
    },
    async execute() {
      writes++;
      throw Error('synthetic timeout');
    },
  });
  await assert.rejects(writer.write(request), { code: 'UNCERTAIN' });
  store.rebuild();
  await assert.rejects(writer.write(request), { code: 'UNCERTAIN' });
  assert.equal(writes, 1);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(writer.write({ ...request, operationId: 'cancelled' }, ac.signal), {
    code: 'CANCELLED',
  });
  assert.equal(store.operation('cancelled'), null);
});
test('writes serialize, and cancelled client still gets remote verification in journal', async (t) => {
  const ac = new AbortController();
  let accepted = false;
  let verifies = 0;
  const { writer, store, reader } = setup(t, {
    async reconcile(req, signal) {
      verifies++;
      if (accepted) {
        assert.equal(signal.aborted, false);
        return { id: 'a', revision: 'r', archived: false };
      }
      return null;
    },
    async execute() {
      accepted = true;
      ac.abort();
      throw Error('cancelled');
    },
  });
  await writer.write(request, ac.signal);
  assert.equal(verifies, 2);
  assert.equal(store.operation('op1').state, 'complete');
  assert.equal(reader.status().stale, true);
});

test('reads cannot publish an intermediate local write snapshot', async (t) => {
  let release;
  const { writer, reader } = setup(t, {
    async reconcile() {
      return null;
    },
    async execute() {
      await new Promise((resolve) => {
        release = resolve;
      });
      return { id: 'a', revision: 'r', archived: false };
    },
  });
  const pending = writer.write({ ...request, operationId: 'in-flight' });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(reader.search('anything'), { code: 'CONFLICT' });
  assert.equal(reader.status().writeInProgress, true);
  release();
  await pending;
  assert.equal(reader.status().writeInProgress, false);
  assert.equal(reader.status().stale, true);
});

test('queued writes serialize and cancelled queued work never mutates', async (t) => {
  let release;
  const executed = [];
  const { writer, store } = setup(t, {
    async reconcile() {
      return null;
    },
    async execute(req) {
      executed.push(req.operationId);
      if (req.operationId === 'first')
        await new Promise((resolve) => {
          release = resolve;
        });
      return { id: 'a', revision: 'r', archived: false };
    },
  });
  const first = writer.write({ ...request, operationId: 'first' });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  const ac = new AbortController();
  const second = writer.write({ ...request, operationId: 'second' }, ac.signal);
  ac.abort();
  assert.deepEqual(executed, ['first']);
  release();
  await first;
  await assert.rejects(second, { code: 'CANCELLED' });
  assert.deepEqual(executed, ['first']);
  assert.equal(store.operation('second'), null);
});
