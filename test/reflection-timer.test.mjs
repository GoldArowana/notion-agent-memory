import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { scheduleReflection } from '../dist/sync/reflection-timer.js';
import { loadConfig } from '../dist/config.js';

test('reflection requires an explicit interval and a write-enabled runtime', () => {
  const env = {
    NOTION_TOKEN: 'test',
    NOTION_DATA_SOURCE_ID: '22c888d3-3a70-44af-ad33-004b5f6c2d8c',
  };
  assert.equal(loadConfig(env).consolidationIntervalSeconds, 0);
  const scheduled = { ...env, KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS: '3600' };
  assert.throws(() => loadConfig(scheduled), /KB_ENABLE_WRITES/);
  assert.equal(
    loadConfig({ ...scheduled, KB_ENABLE_WRITES: 'true' }).consolidationIntervalSeconds,
    3600,
  );
  assert.throws(
    () => loadConfig({ ...env, KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS: '-1' }),
    /INTERVAL_SECONDS/,
  );
});

test('a slow reflection never overlaps itself and shutdown waits for the accepted pass', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  let calls = 0;
  const stop = scheduleReflection(
    1,
    () => {
      calls++;
      return pending.promise;
    },
    assert.fail,
  );
  t.mock.timers.tick(1000);
  await setImmediate();
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(calls, 1);
  let stopped = false;
  const closed = stop().then(() => {
    stopped = true;
  });
  await setImmediate();
  assert.equal(stopped, false);
  pending.resolve();
  await closed;
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(calls, 1);
});

test('a failed reflection can be retried after the interval without logging its source text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const errors = [];
  const stop = scheduleReflection(
    1,
    async () => {
      if (++attempts === 1) throw new Error('private source excerpt');
    },
    (e) => errors.push(e.message),
  );
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], /private source/);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(attempts, 2);
  await stop();
});
