import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';

const dataSourceId = '22c888d3-3a70-44af-ad33-004b5f6c2d8c';
const env = { NOTION_TOKEN: 'test-token', NOTION_DATA_SOURCE_ID: dataSourceId };

test('harness settings default to the full catalog and local reads, and validate explicit overrides', () => {
  const defaults = loadConfig(env);
  assert.equal(defaults.toolset, 'full');
  assert.equal(defaults.autoSyncStaleSeconds, 0);
  for (const toolset of ['full', 'memory', 'minimal']) {
    const config = loadConfig({ ...env, KB_TOOLSET: toolset, KB_AUTO_SYNC_STALE_SECONDS: '86400' });
    assert.equal(config.toolset, toolset);
    assert.equal(config.autoSyncStaleSeconds, 86400);
  }
  assert.throws(() => loadConfig({ ...env, KB_TOOLSET: 'unknown' }), /KB_TOOLSET/);
  for (const value of ['-1', '86401', '0.5', '1e2', 'yes']) {
    assert.throws(
      () => loadConfig({ ...env, KB_AUTO_SYNC_STALE_SECONDS: value }),
      /KB_AUTO_SYNC_STALE_SECONDS/,
    );
  }
});

test('automatic Notion enrichment requires explicit configuration, independent of write access', () => {
  assert.equal(loadConfig({ ...env, KB_ENABLE_WRITES: 'true' }).autoEnrichNotion, false);
  const config = loadConfig({ ...env, KB_AUTO_ENRICH_NOTION: 'true' });
  assert.equal(config.autoEnrichNotion, true);
  assert.equal(config.enableWrites, false);
  assert.throws(
    () => loadConfig({ ...env, KB_AUTO_ENRICH_NOTION: 'yes' }),
    /KB_AUTO_ENRICH_NOTION/,
  );
});

test('local vault defaults, byte caps and explicit ingest roots use native paths', () => {
  const defaults = loadConfig(env);
  assert.equal(defaults.assetDir, join(dirname(defaults.cachePath), 'assets'));
  assert.equal(defaults.maxBytes, 500 * 1024 * 1024);
  assert.equal(defaults.mirrorExternalMedia, true);
  assert.deepEqual(defaults.ingestRoots, []);
  assert.equal(defaults.s3, undefined);
  const dirs = [resolve('fixtures/in'), resolve('sample')];
  const configured = loadConfig({
    ...env,
    KB_INGEST_ROOTS: dirs.join(delimiter),
    KB_ASSET_DIR: 'data/blobs',
    KB_MAX_ASSET_BYTES: '10240',
    KB_MIRROR_EXTERNAL_MEDIA: 'false',
  });
  assert.deepEqual(configured.ingestRoots, dirs);
  assert.equal(configured.assetDir, resolve('data/blobs'));
  assert.equal(configured.maxBytes, 10240);
  assert.equal(configured.mirrorExternalMedia, false);
  assert.throws(() => loadConfig({ ...env, KB_INGEST_ROOTS: 'relative' }), /KB_INGEST_ROOTS/);
  for (const size of ['0', '-1', '512MB', '9007199254740992']) {
    assert.throws(() => loadConfig({ ...env, KB_MAX_ASSET_BYTES: size }), /KB_MAX_ASSET_BYTES/);
  }
  assert.throws(
    () => loadConfig({ ...env, KB_MIRROR_EXTERNAL_MEDIA: 'off' }),
    /KB_MIRROR_EXTERNAL_MEDIA/,
  );
});

test('S3 credentials require a complete configuration; invalid URLs are never echoed', () => {
  const s3 = {
    KB_S3_ENDPOINT: 'https://objects.example.test/',
    KB_S3_BUCKET: 'demo',
    KB_S3_ACCESS_KEY_ID: 'fixture-id',
    KB_S3_SECRET_ACCESS_KEY: 'fixture-secret',
    KB_S3_PUBLIC_BASE_URL: 'https://cdn.example.test/media/',
  };
  assert.throws(
    () => loadConfig({ ...env, KB_S3_SECRET_ACCESS_KEY: s3.KB_S3_SECRET_ACCESS_KEY }),
    /KB_S3_ENDPOINT/,
  );
  const config = loadConfig({ ...env, ...s3 });
  assert.equal(config.s3.region, 'auto');
  assert.equal(config.s3.endpoint, 'https://objects.example.test');
  assert.equal(config.s3.publicBaseUrl, 'https://cdn.example.test/media');
  assert.equal(
    loadConfig({ ...env, ...s3, KB_S3_ENDPOINT: 'http://127.0.0.1:9000' }).s3.endpoint,
    'http://127.0.0.1:9000',
  );
  for (const [key, value] of [
    ['KB_S3_ENDPOINT', 'http://remote.example.test'],
    ['KB_S3_PUBLIC_BASE_URL', 'https://secret@example.test/'],
    ['KB_S3_ENDPOINT', 'https://example.test/?token=fixture-secret'],
  ]) {
    assert.throws(
      () => loadConfig({ ...env, ...s3, [key]: value }),
      (error) =>
        error.message.includes(key) &&
        !error.message.includes(value) &&
        !error.message.includes('fixture-secret'),
    );
  }
});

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
