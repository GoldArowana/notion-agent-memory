import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';

test('unconfigured status reports the fixed runtime patch without accessing Notion', async () => {
  const app = new App(loadConfig({}));
  try {
    const status = app.status();
    assert.equal(status.configured, false);
    assert.equal(status.runtimePatch, '20261123.1');
    assert.equal(status.error, 'CONFIG');
  } finally {
    await app.close();
  }
});

test('configured status reports the same code patch without a network request', async () => {
  const app = new App({
    token: 'synthetic-no-live-credential',
    rootId: '11111111-1111-4111-8111-111111111111',
    dataSourceId: '22222222-2222-4222-8222-222222222222',
    cachePath: ':memory:',
    binding: 'offline-status-patch',
    ttlMs: 600000,
    writes: true,
  });
  try {
    const status = app.status();
    assert.equal(status.configured, true);
    assert.equal(status.writesEnabled, false);
    assert.equal(status.writeRoute, 'disabled');
    assert.equal(status.runtimePatch, '20261123.1');
  } finally {
    await app.close();
  }
});

test('reader status cannot shadow the fixed code patch marker', async () => {
  const app = new App(loadConfig({}));
  app.reader = {
    status() {
      return { runtimePatch: 'data-supplied-value' };
    },
    async quiesce() {},
  };
  try {
    assert.equal(app.status().runtimePatch, '20261123.1');
  } finally {
    await app.close();
  }
});
