import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { finalFixture, rich } from './final-runtime-fixture.mjs';

async function post(origin, path, body, headers = {}) {
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { status: response.status, raw };
}

test('quick capture marks new episodes in a plain Notion schema and replays pre-cognitive receipts verbatim', async (t) => {
  const f = await finalFixture(t);
  const app = await f.launch({ http: true, models: false });
  const auth = { authorization: 'Bearer ' + f.token };
  const original = {
    operation_id: randomUUID(),
    title: 'Existing capture',
    markdown: 'Original immutable observation',
  };
  // Before v7 both entry points used this same create payload and receipt.
  const old = await app.call('kb_create_page', original);
  assert.equal(Object.hasOwn(old, 'capture_tier'), false);
  // Reusing an explicit v8 agent write as a capture changes its provenance.
  const collision = await post(app.base, '/api/v1/capture', original, auth);
  assert.equal(collision.status, 409, collision.raw);
  // A migrated pre-cognitive create receipt has no persisted write provenance.
  const ledger = new DatabaseSync(f.cache);
  try {
    ledger
      .prepare(
        'UPDATE write_operations SET write_trust=NULL,observed_content_hash=NULL,observed_edited_time=NULL WHERE operation_id=?',
      )
      .run(original.operation_id);
    ledger
      .prepare("UPDATE sources SET trust_tier='external_untrusted' WHERE page_id=?")
      .run(old.page_id);
  } finally {
    ledger.close();
  }
  const retry = await post(app.base, '/api/v1/capture', original, auth);
  assert.equal(retry.status, 200, retry.raw);
  assert.deepEqual(JSON.parse(retry.raw), old);
  const fresh = { ...original, operation_id: randomUUID(), title: 'Conference capture' };
  const result = await post(app.base, '/api/v1/capture', fresh, auth);
  assert.equal(result.status, 200, result.raw);
  const page = JSON.parse(result.raw).page_id;
  await app.call('kb_sync', { page_id: page });
  await app.stop();
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    const lookup = db.prepare('SELECT memory_tier,epistemic_status FROM sources WHERE page_id=?');
    assert.deepEqual(
      { ...lookup.get(page) },
      { memory_tier: 'episodic', epistemic_status: 'episode' },
    );
    assert.equal(lookup.get(old.page_id).memory_tier, 'semantic');
    assert.equal(f.calls.creates, 2);
  } finally {
    db.close();
  }
});

test('an opted-in daemon turns a quick capture into a cited procedure without manual indexing or reflection', async (t) => {
  const f = await finalFixture(t);
  const app = await f.launch({ http: true, models: false, reflection: true });
  const answer = await post(
    app.base,
    '/api/v1/capture',
    {
      operation_id: randomUUID(),
      title: 'Deployment drill',
      markdown: 'Before deploying, operators must verify backups.',
    },
    { authorization: 'Bearer ' + f.token },
  );
  assert.equal(answer.status, 200, answer.raw);
  const source = JSON.parse(answer.raw).page_id;
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    const lookup = db.prepare(
      "SELECT s.page_id FROM sources s JOIN knowledge_edges e ON s.page_id=e.from_page_id WHERE e.to_page_id=? AND e.edge_type='derived_from_episode' AND s.memory_tier='procedural'",
    );
    const deadline = Date.now() + 10000;
    while (!lookup.get(source) && Date.now() < deadline) await delay(50);
    assert.ok(
      lookup.get(source),
      'scheduled run must publish a procedure with a link to the capture',
    );
    assert.equal(f.calls.creates, 2);
    const preview = await app.call('memory_consolidate', { dry_run: true });
    assert.deepEqual(preview.proposals, []);
  } finally {
    db.close();
  }
});

test('one daemon serves authenticated MCP and capture, HMAC-only Notion events and durable replay across restart', async (t) => {
  const f = await finalFixture(t);
  const app = await f.launch({ http: true, models: false });
  const auth = { authorization: 'Bearer ' + f.token };
  const input = {
    operation_id: randomUUID(),
    title: 'Field clip',
    markdown: 'Transfercurve protocol',
    url: 'https://example.org/reference',
    media_url: 'https://media.invalid/chart',
    modality: 'image',
    scope: 'lab',
    tags: ['field'],
  };
  for (const path of ['/mcp', '/api/v1/capture']) {
    for (const header of [{}, { authorization: 'Bearer ' + randomUUID() }]) {
      const reply = await post(app.base, path, input, header);
      assert.equal(reply.status, 401, path);
      assert.ok(!reply.raw.includes(f.token));
    }
  }
  assert.equal(f.calls.creates, 0);
  const init = await app.rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'acceptance', version: '1' },
  });
  assert.equal(init.result?.protocolVersion, '2025-11-25', JSON.stringify(init));
  const [catalog, status] = await Promise.all([app.rpc('tools/list'), app.call('kb_status')]);
  assert.ok(catalog.result.tools.some((t) => t.name === 'kb_index_embeddings'));
  assert.equal(status.writes_enabled, true);
  const [captured, concurrent] = await Promise.all([
    post(app.base, '/api/v1/capture', input, auth),
    post(app.base, '/api/v1/capture', input, auth),
  ]);
  assert.equal(captured.status, 200, captured.raw);
  assert.equal(concurrent.status, 200, concurrent.raw);
  const receipt = JSON.parse(captured.raw);
  assert.deepEqual(JSON.parse(concurrent.raw), receipt);
  assert.ok(f.pages.has(receipt.page_id));
  assert.equal(f.calls.creates, 1);
  const view = await app.call('kb_get_page', { page_id: receipt.page_id });
  assert.ok(view.outline.some((b) => b.block_type === 'image'));
  const bookmark = [...f.blocks.values()].find(
    (b) => b.parent.page_id === receipt.page_id && b.type === 'bookmark',
  );
  assert.equal(bookmark.bookmark.url, input.url);
  const image = [...f.blocks.values()].find(
    (b) => b.parent.page_id === receipt.page_id && b.type === 'image',
  );
  assert.equal(image.image.external.url, input.media_url);
  const [keyword] = await app.call('kb_search', {
    query: 'Transfercurve',
    scope: 'lab',
    tags: ['field'],
  });
  assert.equal(keyword.page_id, receipt.page_id);
  assert.equal(keyword.retrieval.mode, 'lexical');
  const event = {
    id: randomUUID(),
    type: 'page.properties_updated',
    entity: { type: 'page', id: receipt.page_id },
    data: { parent: { type: 'data_source', id: f.sources[0] } },
  };
  assert.equal((await post(app.base, '/webhooks/notion', event, auth)).status, 401);
  const signature =
    'sha256=' + createHmac('sha256', f.secret).update(JSON.stringify(event)).digest('hex');
  assert.equal(
    (await post(app.base, '/webhooks/notion', event, { 'x-notion-signature': signature })).status,
    200,
  );
  await app.stop();
  const reopened = await f.launch({ http: true, models: false });
  const replay = await post(reopened.base, '/api/v1/capture', input, auth);
  assert.equal(replay.status, 200, replay.raw);
  assert.deepEqual(JSON.parse(replay.raw), receipt);
  assert.equal(f.calls.creates, 1);
  const changed = await post(
    reopened.base,
    '/api/v1/capture',
    { ...input, title: 'Another request' },
    auth,
  );
  assert.equal(changed.status, 409, changed.raw);
  await reopened.stop();
  const readOnly = await f.launch({ http: true, writes: false, models: false });
  assert.equal(
    (await post(readOnly.base, '/api/v1/capture', { ...input, operation_id: randomUUID() }, auth))
      .status,
    403,
  );
  assert.equal(f.calls.creates, 1);
  assert.equal(
    (await readOnly.call('kb_search', { query: 'Transfercurve' }))[0].page_id,
    receipt.page_id,
  );
});

test('REST capture reaches semantic image retrieval through background jobs without manual indexing', async (t) => {
  const f = await finalFixture(t);
  const daemon = await f.launch({ http: true, vision: true });
  const input = {
    title: 'Spare parts plate',
    media_url: 'https://media.invalid/chart',
    modality: 'image',
    operation_id: randomUUID(),
  };
  const captured = await post(daemon.base, '/api/v1/capture', input, {
    authorization: 'Bearer ' + f.token,
  });
  assert.equal(captured.status, 200, captured.raw);
  const { page_id } = JSON.parse(captured.raw);
  const until = Date.now() + 15000;
  let state;
  do {
    state = await daemon.call('kb_status');
    if (
      f.calls.vision > 0 &&
      f.calls.embeddings.some((batch) => batch.some((s) => s.includes('Turbopump'))) &&
      state.embeddings.embeddedChunks === state.embeddings.totalChunks
    )
      break;
    await delay(125);
  } while (Date.now() < until);
  assert.equal(f.calls.vision, 1);
  assert.ok(
    f.calls.embeddings.some((batch) => batch.some((s) => s.includes('Turbopump'))),
    JSON.stringify(state),
  );
  assert.equal(state.embeddings.embeddedChunks, state.embeddings.totalChunks);
  const [answer] = await daemon.call('kb_search', {
    query: 'orthogonal surge',
    mode: 'semantic',
    rerank: false,
  });
  assert.equal(answer.page_id, page_id);
  assert.equal(answer.chunk_kind, 'image_vlm');
  assert.equal(f.calls.creates, 1);
});

test('embedding MCP indexes only changed chunks after reopen and lexical lookup survives an embedding outage', async (t) => {
  const f = await finalFixture(t);
  const page = f.page('Instrument notebook');
  const blocks = Array.from({ length: 10 }, (_, i) =>
    f.append(page, {
      type: 'paragraph',
      paragraph: { rich_text: rich('Recorded instrument channel ' + i) },
    }),
  );
  const mcp = await f.launch();
  await mcp.call('kb_sync');
  assert.equal((await mcp.call('kb_index_embeddings', { page_id: page.id })).failed, 0);
  const first = f.calls.embeddings.length;
  assert.ok(first >= 1);
  await mcp.call('kb_sync', { mode: 'full' });
  await mcp.call('kb_index_embeddings', { page_id: page.id });
  assert.equal(f.calls.embeddings.length, first);
  await mcp.stop();

  const updated = 'Instrument revision KX_7918A captured';
  const changed = blocks[6];
  changed.paragraph.rich_text = rich(updated);
  page.last_edited_time = changed.last_edited_time = f.time();
  const reopened = await f.launch();
  await reopened.call('kb_sync', { page_id: page.id });
  const stats = await reopened.call('kb_index_embeddings', { page_id: page.id });
  assert.equal(stats.chunksEmbedded, 1);
  assert.equal(stats.embeddingCalls, 1);
  // The title is an additional indexed chunk alongside the ten paragraph blocks.
  assert.equal(stats.cacheHits, stats.totalChunks - 1);
  assert.equal(stats.totalChunks, 11);
  assert.equal(f.calls.embeddings.length, first + 1);
  assert.equal(f.calls.embeddings.at(-1).length, 1);
  assert.match(f.calls.embeddings.at(-1)[0], /KX_7918A/);
  const { embeddings } = await reopened.call('kb_status');
  assert.equal(embeddings.embeddingModel, 'test-vectors');
  assert.equal(embeddings.embeddedChunks, embeddings.totalChunks);
  assert.equal(embeddings.hybridSearchReady, true);
  const exact = (await reopened.call('kb_search', { query: 'KX_7918A', mode: 'lexical' }))[0];
  assert.equal(exact.block_id, changed.id);
  assert.equal(
    f.calls.embeddings.length,
    first + 1,
    'explicit lexical lookup avoids query embedding',
  );
  const [combined] = await reopened.call('kb_search', {
    query: 'KX_7918A',
    mode: 'hybrid',
    rerank: false,
  });
  assert.equal(combined.block_id, changed.id);
  assert.equal(combined.retrieval.lexical_rank, 1);
  assert.ok(combined.retrieval.semantic_rank > 0);
  f.faults.embeddings = true;
  const degraded = await reopened.call('kb_search', {
    query: 'KX_7918A',
    mode: 'hybrid',
    rerank: false,
  });
  assert.equal(degraded[0].block_id, changed.id);
  assert.deepEqual(degraded[0].retrieval.degraded_stages, ['embedding']);
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.ok(
      db
        .prepare(
          'SELECT count(*) AS n FROM chunk_embeddings WHERE dimensions=3 AND length(vector_f32)=12',
        )
        .get().n >= 10,
    );
  } finally {
    db.close();
  }
});

test('semantic retrieval from image OCR preserves exact citations and filters confidential chunks before reranking', async (t) => {
  const f = await finalFixture(t);
  const diagram = f.page('Flow drawing');
  const block = f.append(diagram, {
    type: 'image',
    image: {
      type: 'external',
      external: { url: 'https://media.invalid/chart' },
      caption: rich('Equipment figure'),
    },
  });
  const other = f.page('Equipment companion');
  f.append(other, {
    type: 'paragraph',
    paragraph: {
      rich_text: [
        ...rich('Competing inspection checklist references '),
        {
          type: 'mention',
          mention: { type: 'page', page: { id: diagram.id } },
          plain_text: 'Flow drawing',
        },
      ],
    },
  });
  const confidential = f.page('Restricted pages', f.sources[1], 'private');
  f.append(confidential, {
    type: 'paragraph',
    paragraph: { rich_text: rich('Internal Quiescentrotor identifier.') },
  });

  const mcp = await f.launch({ extras: true, vision: true });
  await mcp.call('kb_sync');
  await mcp.call('kb_mirror_assets', { page_id: diagram.id });
  assert.equal((await mcp.call('kb_analyze_assets', { asset_id: block.id })).assetsAnalyzed, 1);
  assert.equal(f.calls.vision, 1);
  await mcp.call('kb_index_embeddings');
  const query = 'orthogonal surge';
  assert.deepEqual(await mcp.call('kb_search', { query, mode: 'lexical' }), []);
  const hit = (
    await mcp.call('kb_search', { query, mode: 'hybrid', scope: 'project', rerank: true })
  )[0];
  assert.equal(hit.chunk_kind, 'image_vlm');
  assert.equal(hit.page_id, diagram.id);
  assert.equal(hit.block_id, block.id);
  assert.equal(hit.asset_id, block.id);
  assert.equal(new URL(hit.url).hash, '#' + block.id.replaceAll('-', ''));
  assert.equal(hit.retrieval.lexical_rank, null);
  assert.ok(hit.retrieval.cosine > 0.99);
  assert.ok(
    hit.retrieval.graph_boost > 0,
    'the indexed incoming Notion mention benefits this diagram',
  );
  assert.equal(hit.retrieval.rerank_score, 0.99);
  assert.ok(f.calls.reranks.length);
  assert.ok(
    f.calls.reranks
      .at(-1)
      .documents.some((text) => text.includes('Flow drawing') && /Turbopump/i.test(text)),
  );
  assert.ok(f.calls.reranks.at(-1).documents.every((text) => !text.includes('Quiescentrotor')));
  f.faults.rerank = true;
  const [fallback] = await mcp.call('kb_search', { query, scope: 'project', rerank: true });
  assert.equal(fallback.block_id, block.id);
  assert.deepEqual(fallback.retrieval.degraded_stages, ['reranker']);
  f.faults.rerank = false;
  const candidates = await mcp.call('kb_find_similar_or_conflicts', {
    text: query,
    scope: 'project',
  });
  const duplicate = candidates.find((candidate) => candidate.page_id === diagram.id);
  assert.ok(duplicate?.semantic_similarity > 0.99);
  assert.equal(duplicate.lexical_overlap, 0);
  const draft = {
    operation_id: randomUUID(),
    title: 'Alternate equipment note',
    markdown: 'Turbopump cavitation control',
  };
  const guarded = { ...draft, dedup_check: true };
  const preview = await mcp.call('kb_create_page', guarded);
  assert.deepEqual(await mcp.call('kb_create_page', guarded), preview);
  assert.equal(preview.created, false);
  assert.equal(f.calls.creates, 0);
  const cited = preview.similar_or_conflicts.find((candidate) => candidate.page_id === diagram.id);
  assert.equal(cited.block_id, block.id);
  assert.equal(new URL(cited.url).hash, '#' + block.id.replaceAll('-', ''));
  const confirmed = await mcp.call('kb_create_page', draft);
  assert.ok(f.pages.has(confirmed.page_id));
  assert.equal(f.calls.creates, 1);
  const novel = {
    ...draft,
    title: 'Indexing notebook',
    scope: 'new-collection',
    operation_id: randomUUID(),
    dedup_check: true,
  };
  const created = await mcp.call('kb_create_page', novel);
  assert.ok(f.pages.has(created.page_id));
  await mcp.call('kb_index_embeddings');
  assert.equal(f.calls.creates, 2);
  await mcp.stop();

  // Narrow the same disk cache to one authorized source. A warm semantic cache
  // or reranker must not reintroduce the other source.
  const limited = await f.launch({ extras: false });
  assert.deepEqual(await limited.call('kb_create_page', draft), confirmed);
  assert.deepEqual(
    await limited.call('kb_create_page', novel),
    created,
    'committed guarded create replays before comparing itself',
  );
  assert.equal(f.calls.creates, 2);
  const scoped = await limited.call('kb_search', { query, mode: 'hybrid', rerank: true });
  assert.ok(scoped.length);
  assert.ok(scoped.every((row) => row.page_id !== confidential.id));
  assert.ok(f.calls.reranks.at(-1).documents.every((text) => !text.includes('Quiescentrotor')));
  const neighbors = await limited.call('kb_find_similar_or_conflicts', {
    text: 'Internal Quiescentrotor identifier.',
  });
  assert.ok(neighbors.every((candidate) => candidate.page_id !== confidential.id));
});

test('confirmed create returns its receipt through a refresh and queue failure and repairs the cache without resending', async (t) => {
  const f = await finalFixture(t);
  const mcp = await f.launch();
  await mcp.call('kb_status');
  const db = new DatabaseSync(f.cache);
  const draft = {
    operation_id: randomUUID(),
    title: 'Cache repair verification',
    markdown: 'RetrofittedThermocouple',
  };
  let receipt;
  try {
    db.exec(
      "CREATE TRIGGER fixture_queue_failure BEFORE INSERT ON sync_jobs WHEN NEW.job_type='sync_page' BEGIN SELECT RAISE(FAIL,'injected unavailable repair queue'); END",
    );
    f.faults.pageReads = true;
    receipt = await mcp.call('kb_create_page', draft);
    assert.equal(receipt.cache_refreshed, false);
    assert.ok(f.pages.has(receipt.page_id));
    assert.equal(f.calls.creates, 1);
    db.exec('DROP TRIGGER fixture_queue_failure');
  } finally {
    f.faults.pageReads = false;
    db.close();
  }
  await mcp.stop();
  const daemon = await f.launch({ http: true });
  assert.deepEqual(await daemon.call('kb_create_page', draft), receipt);
  const until = Date.now() + 15000;
  let hit;
  do {
    [hit] = await daemon.call('kb_search', {
      query: 'RetrofittedThermocouple',
      mode: 'lexical',
      rerank: false,
    });
    if (hit) break;
    await delay(125);
  } while (Date.now() < until);
  assert.equal(hit?.page_id, receipt.page_id);
  assert.equal(f.calls.creates, 1);
});
