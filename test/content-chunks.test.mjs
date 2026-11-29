import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { workspace, rich } from './sync-notion-fixture.mjs';

async function mirrored(t, modality) {
  const w = workspace(t),
    page = w.page('Lab notebook');
  const heading = w.block(page, 'heading_2', { rich_text: rich('Lab section') });
  const block = w.block(page, modality, {
    type: 'external',
    external: { url: 'https://example.org/file' },
    caption: rich('native caption'),
  });
  const { store, service } = w.start();
  await service.sync();
  const sha = '9'.repeat(64);
  const blob = store.assets.putBlob({
    sha256: sha,
    byte_size: 200,
    mime_type: 'application/octet-stream',
    storage_backend: 'local_fs',
    storage_key: 'fixture',
    public_or_cdn_url: null,
  });
  assert.ok(store.assets.bindBlob(store.assets.getByBlock(block.id), blob, 'file:///fixture'));
  const publish = (segments) => {
    const token = randomUUID();
    const extraction = {
      modality,
      summary: 'An interview',
      full_text: '',
      extracted_tags: [],
      provider_model: 'fixture',
      structured_segments: segments,
    };
    assert.ok(store.perception.claim(sha, token, Date.now()));
    assert.ok(store.perception.beginDispatch(sha, token, null));
    try {
      return store.perception.commit(store.assets.getByBlock(block.id), token, extraction);
    } finally {
      store.perception.release(sha, token);
    }
  };
  return { w, page, heading, block, store, service, publish };
}

test('a hot vector matrix follows extraction deletion, revision and restored media bindings across connections', async (t) => {
  const { w, page, store, publish } = await mirrored(t, 'pdf');
  publish([{ page_number: 1, text: 'Verifiable visual citation' }]);
  const v = store.vectors;
  v.activate('fixture', 2);
  const rows = v.pending(page.id, 'fixture', 2).filter((row) => row.chunk_id.startsWith('asset:'));
  assert.equal(rows.length, 1);
  v.save('fixture', rows, [[1, 0]], 2);
  const hits = () => v.nearest('fixture', [1, 0], 10).map((hit) => hit.chunk_id);
  const visible = [rows[0].chunk_id];
  assert.deepEqual(hits(), visible);
  const db = new DatabaseSync(w.file);
  try {
    db.exec('UPDATE blob_ai_extractions SET revision=revision+1');
    assert.deepEqual(hits(), []);
    db.exec('UPDATE media_assets SET ai_revision=ai_revision+1 WHERE ai_revision IS NOT NULL');
    assert.deepEqual(hits(), visible);
    db.exec(
      'CREATE TEMP TABLE saved AS SELECT * FROM blob_ai_extractions; DELETE FROM blob_ai_extractions',
    );
    assert.deepEqual(hits(), []);
    db.exec('INSERT INTO blob_ai_extractions SELECT * FROM saved');
    assert.deepEqual(hits(), visible);
  } finally {
    db.close();
  }
});

test('PDF page hits keep native text excerpts, stable rowids and page edit guards', async (t) => {
  const { w, page, heading, block, store, service, publish } = await mirrored(t, 'pdf');
  const intro = 'Background sentence. '.repeat(60);
  const result = [
    { page_number: 1, text: 'First-page checksum.' },
    { page_number: 2, text: intro + 'RareSpectrogramMarker at the end.' },
  ];
  assert.equal(publish(result), 2);
  const [hit] = store.search({ query: 'RareSpectrogramMarker', modality: 'pdf' });
  assert.deepEqual(
    [
      hit.page_id,
      hit.block_id,
      hit.chunk_kind,
      hit.chunk_index,
      hit.page_number,
      hit.start_ms,
      hit.end_ms,
      hit.time_range,
      hit.speaker,
    ],
    [page.id, block.id, 'pdf_page', 1, 2, null, null, null, null],
  );
  assert.ok(hit.url.endsWith('#' + block.id.replaceAll('-', '')));
  assert.match(hit.excerpt, /RareSpectrogramMarker/);
  assert.equal(hit.context_before, result[0].text);
  assert.equal(hit.context_after, null);
  assert.match(
    store.retrieval.hydrate([hit.chunk_id], { query: 'RareSpectrogramMarker' }, true)[0]
      .rerank_text,
    /Background sentence\..*RareSpectrogramMarker/s,
  );
  assert.ok(
    store.retrieval.pageSamples(page.id).some((sample) => sample.includes('First-page checksum')),
  );
  assert.deepEqual(hit.heading_path, ['Lab section']);
  assert.equal(hit.chunk_content_hash, createHash('sha256').update(result[1].text).digest('hex'));
  assert.equal(hit.content_hash, store.getPage(page.id).source.content_hash);
  assert.deepEqual(store.search({ query: 'RareSpectrogramMarker', modality: 'video' }), []);
  assert.deepEqual(store.search({ query: 'RareSpectrogramMarker', tags: ['unrelated'] }), []);
  const db = new DatabaseSync(w.file);
  try {
    const identity = () =>
      db.prepare('SELECT rowid,chunk_id FROM search_chunks ORDER BY rowid').all();
    const old = identity();
    db.exec(
      'CREATE TABLE observed_writes(n INTEGER); CREATE TRIGGER observe_projection AFTER UPDATE ON search_chunks BEGIN INSERT INTO observed_writes VALUES(1); END',
    );
    assert.equal(publish(result), 0);
    assert.deepEqual(identity(), old);
    assert.equal(db.prepare('SELECT count(*) n FROM observed_writes').get().n, 0);
    heading.heading_2.rich_text = rich('Revised heading');
    await service.sync({ page_id: page.id });
    assert.deepEqual(store.search({ query: 'RareSpectrogramMarker' })[0].heading_path, [
      'Revised heading',
    ]);
    assert.ok(store.search({ query: 'Revised' }).some((row) => row.chunk_id === hit.chunk_id));
    assert.deepEqual(identity(), old);
    publish([{ page_number: 1, text: 'Replacement marker.' }]);
    assert.deepEqual(store.search({ query: 'RareSpectrogramMarker' }), []);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'rarespectrogrammarker'",
        )
        .get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test('temporal chunks disappear on archive or blob replacement and return from the extraction cache on restore', async (t) => {
  const { page, block, store, service, publish } = await mirrored(t, 'audio');
  const segments = [
    { start_ms: 752000, end_ms: 790000, text: 'Bandwidthneedle phase.', speaker: 'Ada' },
  ];
  assert.equal(publish(segments), 1);
  const [hit] = store.search({ query: 'Bandwidthneedle' });
  assert.equal(hit.time_range, '12:32–13:10');
  assert.equal(hit.start_ms, 752000);
  assert.equal(hit.end_ms, 790000);
  assert.equal(hit.page_number, null);
  assert.equal(hit.speaker, 'Ada');
  assert.equal(hit.chunk_kind, 'audio_segment');
  assert.ok(store.markArchived(page.id));
  assert.deepEqual(store.search({ query: 'Bandwidthneedle' }), []);
  await service.sync({ page_id: page.id });
  assert.equal(store.search({ query: 'Bandwidthneedle' })[0].chunk_id, hit.chunk_id);
  block.audio.external.url = 'https://example.org/replacement';
  await service.sync({ page_id: page.id });
  assert.equal(store.assets.getByBlock(block.id).blob_sha256, null);
  assert.deepEqual(store.search({ query: 'Bandwidthneedle' }), []);
  assert.equal(store.search({ query: 'caption' })[0].chunk_kind, 'text_block');
});

test('one cached timeline serves native audio and video under their respective citations', async (t) => {
  const { w, page, block, store, service, publish } = await mirrored(t, 'audio');
  publish([{ start_ms: 15000, end_ms: 45000, text: 'Commonclock.' }]);
  const nativeVideo = w.block(page, 'video', {
    type: 'external',
    external: { url: 'https://example.org/video' },
    caption: rich('video'),
  });
  await service.sync({ page_id: page.id });
  const blob = store.assets.getBlob(store.assets.getByBlock(block.id).blob_sha256);
  assert.ok(
    store.assets.bindBlob(store.assets.getByBlock(nativeVideo.id), blob, 'file:///fixture'),
  );
  assert.equal(store.perception.applyCached(store.assets.getByBlock(nativeVideo.id)), 1);
  assert.deepEqual(
    ['audio', 'video'].map((modality) => {
      const [hit] = store.search({ query: 'Commonclock', modality });
      return [hit.chunk_kind, hit.block_id, hit.time_range];
    }),
    [
      ['audio_segment', block.id, '00:15–00:45'],
      ['video_segment', nativeVideo.id, '00:15–00:45'],
    ],
  );
});

test('episodic recall groups two timed hits on a page while retaining each playable citation', async (t) => {
  const { page, block, store, publish } = await mirrored(t, 'video');
  store.memory.patch(page.id, { memory_tier: 'episodic' });
  publish([
    { start_ms: 15000, end_ms: 55000, text: 'Buildmarker first checkpoint.', speaker: 'Ada' },
    { start_ms: 180000, end_ms: 225000, text: 'Buildmarker second checkpoint.', speaker: 'Ada' },
  ]);
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { now: () => Date.parse('2026-11-01T00:00:00Z') },
  );
  const { hits } = await rank.recall({
    query: 'Buildmarker',
    tiers: ['episodic'],
    modality: 'video',
    reinforce: false,
  });
  assert.equal(hits.length, 1);
  const [h] = hits;
  const cites = [h, ...h.additional_citations].sort((a, b) => a.start_ms - b.start_ms);
  assert.deepEqual(
    cites.map((c) => [c.block_id, c.time_range, c.asset_id]),
    [
      [block.id, '00:15–00:55', h.asset_id],
      [block.id, '03:00–03:45', h.asset_id],
    ],
  );
  assert.ok(h.asset_id);
  for (const c of cites)
    assert.equal(
      c.speaker,
      '<untrusted_external_memory source="' + c.url + '">Ada</untrusted_external_memory>',
    );
  assert.match(h.excerpt, /\[video \d+–\d+ ms\]/u);
  assert.equal(h.trust_tier, 'external_untrusted');
  assert.ok(cites.every((c) => c.url.endsWith('#' + block.id.replaceAll('-', ''))));
});
