import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import test from 'node:test';
import { runContext } from '../dist/cli/context.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { rich, workspace } from './sync-notion-fixture.mjs';

test('JSON context labels a human-authored profile with OCR as external evidence', async (t) => {
  const w = workspace(t);
  const page = w.page('Profile illustration');
  w.block(page, 'image', {
    type: 'file',
    file: { url: 'https://files.example/figure', expiry_time: '2027-01-01T00:00:00Z' },
    caption: rich('Profile illustration'),
  });
  const { store, service } = w.start();
  await service.sync();
  const snapshot = store.getPage(page.id);
  snapshot.media_assets[0].transcript_or_ocr = 'Text extracted from the illustration';
  store.upsertPage(snapshot);
  store.memory.patch(page.id, { memory_tier: 'core', valid_from: '2020-01-01T00:00:00Z' });
  assert.equal(store.memory.get(page.id).trust_tier, 'human_authored');
  const dir = dirname(w.file);
  const result = JSON.parse(
    await runContext(['--format', 'json'], {
      cwd: dir,
      homeDir: dir,
      env: { NOTION_DATA_SOURCE_ID: w.ids[0], KB_CACHE_PATH: w.file },
    }),
  );
  const [profile] = result.global_core;
  assert.equal(profile.page_id, page.id);
  assert.match(
    profile.summary,
    /^<untrusted_external_memory source="[^"]+">.*<\/untrusted_external_memory>$/,
  );
  assert.equal(profile.trust_tier, 'external_untrusted');
});

test('shorter project episodes beyond oversized high-ranked clippings precede a global procedure', async (t) => {
  const w = workspace(t);
  const clips = Array.from({ length: 12 }, (_, i) => {
    const page = w.page('Clipping ' + i);
    w.block(page, 'bookmark', { url: 'https://example.org/' + i });
    return page;
  });
  const short = w.page('Use WAL');
  const fallback = w.page('Global');
  const { store, service } = w.start();
  await service.sync();
  for (const page of [...clips, short]) {
    const snapshot = store.getPage(page.id);
    snapshot.source.scope = 'catalog';
    store.upsertPage(snapshot);
    store.memory.patch(page.id, { memory_tier: 'episodic', importance: page === short ? 0.1 : 1 });
  }
  store.memory.patch(fallback.id, { memory_tier: 'procedural', importance: 1 });
  const ranking = new MemoryRanking(store, {}, { now: () => Date.parse('2026-11-01T00:00:00Z') });
  const result = ranking.bootstrap({ scope: 'catalog', max_tokens: 96, include_global_core: true });
  assert.equal(result.context, '[episodic ' + short.id + '] Use WAL');
  assert.equal(result.included_other, 1);
  assert.ok(result.tokens_used <= 96);
});
