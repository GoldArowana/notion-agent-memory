import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';

const dataSourceId = '22c888d3-3a70-44af-ad33-004b5f6c2d8c';
const env = { NOTION_TOKEN: 'test-token', NOTION_DATA_SOURCE_ID: dataSourceId };

test('config normalizes IDs, keeps cache paths platform-native and requires explicit writes', () => {
  const first = loadConfig({
    ...env,
    NOTION_DATA_SOURCE_ID: dataSourceId.replaceAll('-', '').toUpperCase(),
  });
  assert.equal(first.dataSourceId, dataSourceId);
  assert.equal(first.rootId, undefined);
  assert.equal(first.enableWrites, false);
  assert.equal(first.cachePath, join(homedir(), '.notion-agent-memory', 'v2', 'knowledge.sqlite'));
  const second = loadConfig({
    ...env,
    KB_CACHE_PATH: 'cache/demo.sqlite',
    NOTION_ROOT_ID: dataSourceId,
    KB_ENABLE_WRITES: 'true',
  });
  assert.equal(second.cachePath, resolve('cache/demo.sqlite'));
  assert.equal(second.rootId, dataSourceId);
  assert.equal(second.enableWrites, true);
});

test('config rejects missing binding, invalid IDs and ambiguous write flags', () => {
  assert.throws(() => loadConfig({}), /NOTION_TOKEN/);
  assert.throws(() => loadConfig({ NOTION_TOKEN: 'test' }), /NOTION_DATA_SOURCE_ID/);
  assert.throws(() => loadConfig({ ...env, NOTION_ROOT_ID: 'wrong' }), /NOTION_ROOT_ID/);
  assert.throws(() => loadConfig({ ...env, KB_ENABLE_WRITES: 'yes' }), /KB_ENABLE_WRITES/);
});

test('multi-source roles and sync configuration are explicit and secret values are never interpolated into errors', () => {
  const notes = 'f1c7b124-b350-411d-815a-b9aeb47ae685';
  const entities = '72d03373-6edc-421a-925f-de8d53988cdf';
  const c = loadConfig({
    ...env,
    KB_EXTRA_DATA_SOURCE_IDS: `notes=${notes},entities=${entities.toUpperCase()},${dataSourceId}`,
    KB_WEBHOOK_PORT: '8093',
    NOTION_WEBHOOK_SECRET: 'fixture-signing-token',
    KB_BACKGROUND_SYNC_INTERVAL_SECONDS: '60',
  });
  assert.deepEqual(c.extraDataSourceIds, [notes, entities]);
  assert.deepEqual(c.extraDataSourceRoles, { [notes]: 'notes', [entities]: 'entities' });
  assert.equal(c.intervalSeconds, 60);
  assert.equal(c.webhookPort, 8093);
  assert.equal(loadConfig(env).intervalSeconds, 0);
  assert.equal(loadConfig(env).webhookPort, undefined);
  assert.equal(
    loadConfig({ ...env, KB_EXTRA_DATA_SOURCE_IDS: notes }).extraDataSourceRoles[notes],
    'general',
  );
  for (const value of ['other=' + notes, notes + ',', 'notes=' + notes + ',entities=' + notes])
    assert.throws(
      () => loadConfig({ ...env, KB_EXTRA_DATA_SOURCE_IDS: value }),
      /KB_EXTRA_DATA_SOURCE_IDS/,
    );
  for (const v of ['-1', '1e3', 'bad', '65536', '0'])
    assert.throws(() => loadConfig({ ...env, KB_WEBHOOK_PORT: v }), /KB_WEBHOOK_PORT/);
  assert.throws(
    () => loadConfig({ ...env, KB_BACKGROUND_SYNC_INTERVAL_SECONDS: '1.5' }),
    /INTERVAL_SECONDS/,
  );
  assert.throws(() => loadConfig({ ...env, KB_WEBHOOK_PORT: '8093' }), /WEBHOOK_SECRET/);
  const once = loadConfig({
    ...env,
    KB_WEBHOOK_PORT: '8093',
    KB_WEBHOOK_VERIFICATION_FILE: 'private/once.txt',
  });
  assert.equal(once.verificationFile, resolve('private/once.txt'));
});
