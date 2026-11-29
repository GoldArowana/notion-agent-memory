import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { perceptionFixture } from './perception-runtime-fixture.mjs';

function jobs(cache) {
  const db = new DatabaseSync(cache, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT status,attempts FROM sync_jobs WHERE job_type='analyze_asset' ORDER BY target_id",
      )
      .all();
  } finally {
    db.close();
  }
}

test('stdio sync and mirroring remain usable without model credentials; another worker drains duplicate images once', async (t) => {
  const f = await perceptionFixture(t, ['image', 'image']);
  const offline = f.launch({ keys: false });
  assert.equal((await offline.call('kb_status')).ai_provider.status, 'unconfigured');
  await offline.call('kb_sync');
  assert.equal((await offline.call('kb_mirror_assets')).assetsMirrored, 2);
  await assert.rejects(offline.call('kb_analyze_assets'), /configur|provider|API key/i);
  assert.equal(
    (await offline.call('kb_get_asset', { block_id: f.assets[0].block.id })).processing_status,
    'pending_ai',
  );
  assert.deepEqual(
    jobs(f.cache).map((j) => [j.status, j.attempts]),
    [
      ['queued', 0],
      ['queued', 0],
    ],
  );
  await offline.stop();
  // Step 3 allowed imported media to use a text ID distinct from its native block UUID.
  const legacy = 'legacy:figure-A';
  const cache = new DatabaseSync(f.cache);
  try {
    cache
      .prepare('UPDATE media_assets SET asset_id=? WHERE block_id=?')
      .run(legacy, f.assets[0].block.id);
  } finally {
    cache.close();
  }
  const worker = f.launch({ worker: true });
  const deadline = Date.now() + 12_000;
  while (jobs(f.cache).some((j) => j.status !== 'completed') && Date.now() < deadline)
    await delay(40);
  await worker.stop();
  assert.deepEqual(
    jobs(f.cache).map((j) => j.status),
    ['completed', 'completed'],
  );
  assert.equal(f.calls.image, 1);
  const mcp = f.launch({ keys: false });
  const legacyTranscript = await mcp.call('kb_get_timeline_or_transcript', { asset_id: legacy });
  assert.equal(legacyTranscript.block_id, f.assets[0].block.id);
  const hits = (
    await mcp.call('kb_search', { query: 'Quartzcontroller', modality: 'image' })
  ).filter((h) => h.chunk_kind === 'image_vlm');
  assert.deepEqual(hits.map((h) => h.block_id).sort(), f.assets.map((a) => a.block.id).sort());
  for (const hit of hits) {
    assert.equal(new URL(hit.url).hash, '#' + hit.block_id.replaceAll('-', ''));
    const timeline = await mcp.call('kb_get_timeline_or_transcript', { block_id: hit.block_id });
    assert.match(timeline.full_text, /Quartzcontroller/);
  }
  const retired = f.assets[0];
  retired.page.in_trash = true;
  await mcp.call('kb_sync', { mode: 'tombstone_sweep' });
  await assert.rejects(mcp.call('kb_get_timeline_or_transcript', { block_id: retired.block.id }));
  const visible = await mcp.call('kb_search', { query: 'Quartzcontroller' });
  assert.ok(visible.every((hit) => hit.page_id === f.assets[1].page.id));
  assert.equal(f.calls.image, 1);
});

test('ASR multipart and PDF fallback produce time- and page-specific citations through MCP', async (t) => {
  const f = await perceptionFixture(t, ['audio', 'pdf']);
  const mcp = f.launch();
  await mcp.call('kb_sync');
  assert.equal((await mcp.call('kb_mirror_assets')).assetsMirrored, 2);
  await assert.rejects(
    mcp.call('kb_analyze_assets', { asset_id: f.assets[0].block.id, writeback_to_notion: true }),
    /writ/i,
  );
  assert.equal(f.calls.audio, 0);
  const result = await mcp.call('kb_analyze_assets');
  assert.equal(result.failed, 0);
  assert.equal(result.assetsAnalyzed, 2);
  assert.ok(result.chunksCreated >= 5);
  assert.equal(f.calls.audio, 1);
  assert.equal(f.calls.pdf, 1);
  const [audio, pdf] = f.assets;
  const [window] = await mcp.call('kb_search', { query: 'Thrustermeasurement', modality: 'audio' });
  assert.equal(window.chunk_kind, 'audio_segment');
  assert.equal(window.block_id, audio.block.id);
  assert.ok(
    window.start_ms <= 220000 &&
      window.end_ms >= 230000 &&
      window.end_ms - window.start_ms <= 120000,
  );
  assert.equal(new URL(window.url).hash, '#' + audio.block.id.replaceAll('-', ''));
  const selected = await mcp.call('kb_get_timeline_or_transcript', {
    asset_id: audio.block.id,
    start_ms: 220000,
    end_ms: 230000,
  });
  assert.ok(selected.segments.length > 0);
  assert.ok(selected.segments.every((s) => s.end_ms > 220000 && s.start_ms < 230000));
  assert.match(selected.full_text, /Thrustermeasurement/);
  const [page] = await mcp.call('kb_search', { query: 'Quartzpressure', modality: 'pdf' });
  assert.equal(page.chunk_kind, 'pdf_page');
  assert.equal(page.block_id, pdf.block.id);
  assert.equal(page.page_number, 2);
  const doc = await mcp.call('kb_get_timeline_or_transcript', {
    block_id: pdf.block.id,
    page_number: 2,
  });
  assert.deepEqual(
    doc.segments.map((s) => s.page_number),
    [2],
  );
  assert.match(doc.full_text, /Quartzpressure/);
  assert.doesNotMatch(doc.full_text, /Introductory/);
  assert.equal(f.calls.mutations, 0);
});

test('explicit Notion enrichment keeps one companion beside its image across forced analyses and syncs', async (t) => {
  const f = await perceptionFixture(t, ['image']);
  const [{ page, block, following }] = f.assets;
  const mcp = f.launch({ writes: true });
  await mcp.call('kb_sync');
  await mcp.call('kb_mirror_assets');
  const first = await mcp.call('kb_analyze_assets', {
    asset_id: block.id,
    writeback_to_notion: true,
  });
  assert.equal(first.failed, 0);
  assert.equal(first.notionBlocksEnriched, 1);
  const siblings = f.children.get(page.id);
  assert.deepEqual(
    siblings.map((b) => b.type),
    ['image', 'toggle', 'paragraph'],
  );
  const toggle = siblings[1].id;
  assert.ok(f.children.get(toggle).some((b) => b.type === 'callout'));
  assert.equal(siblings[0].id, block.id);
  assert.equal(siblings[2].id, following.id);
  const humanNote = f.appendUserNote(toggle, 'Reviewed by the diagram author.');
  const beforeReplay = f.calls.mutations;
  const replay = await mcp.call('kb_analyze_assets', {
    asset_id: block.id,
    writeback_to_notion: true,
  });
  assert.equal(replay.cacheHitsBySha256, 1);
  assert.equal(replay.notionBlocksEnriched, 0);
  assert.equal(f.calls.mutations, beforeReplay);
  const second = await mcp.call('kb_analyze_assets', {
    asset_id: block.id,
    force_reanalyze: true,
    writeback_to_notion: true,
  });
  assert.equal(second.failed, 0);
  assert.equal(f.calls.image, 2);
  assert.ok(
    f.children
      .get(toggle)
      .some(
        (b) =>
          b.id === humanNote.id &&
          b.paragraph.rich_text[0].text.content === 'Reviewed by the diagram author.',
      ),
  );
  assert.deepEqual(
    siblings.map((b) => b.id),
    [block.id, toggle, following.id],
  );
  const mutations = f.calls.mutations;
  await mcp.call('kb_sync', { mode: 'full' });
  const idle = await mcp.call('kb_analyze_assets');
  assert.equal(idle.assetsAnalyzed, 0);
  assert.equal(f.calls.image, 2);
  assert.equal(f.calls.mutations, mutations);
  assert.deepEqual(
    siblings.map((b) => b.id),
    [block.id, toggle, following.id],
  );
});
