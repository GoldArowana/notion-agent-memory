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
