import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoSyncCoordinator } from '../dist/sync/auto-sync.js';
import { workspace } from './sync-notion-fixture.mjs';

test('auto sync is opt-in, persists successful scans, and honors the TTL across restarts', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') });
  const fixture = workspace(t);
  const page = fixture.page('User profile');
  let { store, service } = fixture.start();
  const disabled = new AutoSyncCoordinator(store, service, 0);
  assert.deepEqual(await disabled.ensureFresh(), { synced: false, reason: 'disabled' });
  assert.equal(fixture.calls.length, 0);
  assert.equal((await disabled.ensureFresh({ force: true })).synced, true);
  assert.equal(store.getState('last_auto_sync_at'), new Date().toISOString());
  assert.equal(store.getPage(page.id).source.title, 'User profile');

  ({ store, service } = fixture.start());
  const enabled = new AutoSyncCoordinator(store, service, 60);
  fixture.calls.length = 0;
  t.mock.timers.tick(59_999);
  assert.deepEqual(await enabled.ensureFresh(), { synced: false, reason: 'fresh' });
  assert.equal(fixture.calls.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await enabled.ensureFresh(), { synced: true, reason: 'synced' });
  assert.ok(fixture.calls.some((call) => call.action === 'query'));
  fixture.calls.length = 0;
  assert.equal((await enabled.ensureFresh({ force: true })).synced, true);
  assert.ok(fixture.calls.some((call) => call.action === 'query'));
});

test('manual content scans count, empty caches and newly bound sources still refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') });
  const fixture = workspace(t, { extras: 1 });
  const initial = fixture.start({ extraDataSourceIds: [] });
  const autoSync = new AutoSyncCoordinator(initial.store, initial.service, 3600);
  await initial.service.sync();
  const first = fixture.page('First source');
  assert.equal((await autoSync.ensureFresh()).synced, true);
  assert.equal(initial.store.getPage(first.id).source.title, 'First source');
  t.mock.timers.tick(3_600_000);
  await initial.service.sync();
  assert.equal((await autoSync.ensureFresh()).reason, 'fresh');

  const other = fixture.page('Second source', fixture.ids[1]);
  const { store, service } = fixture.start();
  const broader = new AutoSyncCoordinator(store, service, 3600);
  assert.equal((await broader.ensureFresh()).synced, true);
  assert.equal(store.getPage(other.id).source.title, 'Second source');
  assert.equal((await broader.ensureFresh()).reason, 'fresh');
});

test('concurrent context loads share the scan even after a caller reaches its soft timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store } = workspace(t).start();
  const gate = Promise.withResolvers();
  const calls = [];
  const coordinator = new AutoSyncCoordinator(
    store,
    {
      sync(input) {
        calls.push(input);
        return gate.promise;
      },
    },
    60,
  );
  const short = coordinator.ensureFresh({ timeoutMs: 10 });
  const session = coordinator.ensureFresh();
  t.mock.timers.tick(10);
  const expired = await short;
  assert.equal(expired.reason, 'degraded');
  assert.match(expired.error, /timed out/);
  const late = coordinator.ensureFresh({ force: true, timeoutMs: 10_000 });
  t.mock.timers.tick(7990);
  assert.equal((await session).reason, 'degraded');
  assert.equal(store.getState('last_auto_sync_at'), null);
  gate.resolve({ pagesDeferred: 0 });
  assert.equal((await late).synced, true);
  assert.deepEqual(calls, [{ mode: 'incremental' }]);
  assert.ok(store.getState('last_auto_sync_at'));
});

test('upstream failures and deferred pages leave freshness unchanged and allow retry', async (t) => {
  const { store } = workspace(t).start();
  const service = {
    async sync() {
      throw new Error('Sensitive upstream information');
    },
  };
  const coordinator = new AutoSyncCoordinator(store, service, 60);
  const failure = await coordinator.ensureFresh();
  assert.equal(failure.reason, 'degraded');
  assert.doesNotMatch(failure.error, /Sensitive/);
  assert.equal(store.getState('last_auto_sync_at'), null);
  service.sync = async () => ({ pagesDeferred: 1 });
  assert.equal((await coordinator.ensureFresh()).reason, 'degraded');
  assert.equal(store.getState('last_auto_sync_at'), null);
  service.sync = async () => ({ pagesDeferred: 0 });
  assert.equal((await coordinator.ensureFresh()).synced, true);
});
