import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './subprocess-env.mjs';

const dataSource = '22c888d3-3a70-44af-ad33-004b5f6c2d8c';
const readTools = [
  'kb_analyze_assets',
  'kb_find_similar_or_conflicts',
  'kb_get_asset',
  'kb_get_neighbors',
  'kb_get_page',
  'kb_get_timeline_or_transcript',
  'kb_index_embeddings',
  'kb_mirror_assets',
  'kb_search',
  'kb_status',
  'kb_sync',
  'memory_bootstrap',
  'memory_consolidate',
  'memory_expand',
  'memory_recall',
];

async function launch(t, writable) {
  const dir = await mkdtemp(join(tmpdir(), 'notion-mcp-'));
  const child = spawn(
    process.execPath,
    [
      '--import',
      new URL('./mcp-notion.mjs', import.meta.url).href,
      fileURLToPath(new URL('../dist/index.js', import.meta.url)),
    ],
    {
      env: {
        ...fixtureEnv(),
        NOTION_TOKEN: 'fixture-token',
        NOTION_ROOT_ID: '',
        NOTION_DATA_SOURCE_ID: dataSource,
        KB_CACHE_PATH: join(dir, 'nested', 'kb.sqlite'),
        KB_ENABLE_WRITES: String(writable),
        KB_EXTRA_DATA_SOURCE_IDS: '',
        KB_WEBHOOK_PORT: '',
        KB_BACKGROUND_SYNC_INTERVAL_SECONDS: '',
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try {
      const [code] = await closed;
      assert.equal(code, 0, stderr);
    } finally {
      clearTimeout(timer);
      await rm(dir, { recursive: true, force: true });
    }
  });
  let id = 0;
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function rpc(method, params = {}) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done, false, 'MCP exited before answering: ' + stderr);
      const message = JSON.parse(line.value);
      if (message.id === requestId) return message;
    }
  }
  return { rpc, send };
}

function unpack(reply) {
  assert.ok(!reply.error, JSON.stringify(reply.error));
  assert.ok(!reply.result.isError, JSON.stringify(reply.result.content));
  return JSON.parse(reply.result.content[0].text);
}

test('modern stdio exposes fifteen tools in read-only mode and rejects remote writes', async (t) => {
  const { rpc } = await launch(t, false);
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const listed = await rpc('tools/list', { _meta });
  assert.deepEqual(
    listed.result?.tools.map((entry) => entry.name).sort(),
    readTools,
    JSON.stringify(listed),
  );
  const status = unpack(await rpc('tools/call', { _meta, name: 'kb_status', arguments: {} }));
  for (const name of ['memory_recall', 'memory_bootstrap']) {
    const hints = listed.result.tools.find((tool) => tool.name === name).annotations;
    assert.equal(hints.readOnlyHint, false);
    assert.equal(hints.idempotentHint, false);
  }
  assert.equal(status.writes_enabled, false);
  assert.deepEqual(status.embeddings, {
    totalChunks: 0,
    embeddedChunks: 0,
    embeddingModel: null,
    hybridSearchReady: false,
  });
  assert.equal(status.ai_provider.status, 'unconfigured');
  assert.equal(status.auto_enrich_notion, false);
  assert.equal(status.data_source_id, dataSource);
  assert.deepEqual(
    status.data_sources.map((source) => source.data_source_id),
    [dataSource],
  );
  assert.equal(status.knowledge_edges, 0);
  assert.equal(status.sync_jobs.queued, 0);
  assert.deepEqual(status.vault, { totalBlobs: 0, totalVaultBytes: 0, pendingMirrorCount: 0 });
  const blocked = await rpc('tools/call', {
    _meta,
    name: 'kb_create_page',
    arguments: { operation_id: randomUUID(), title: 'Blocked' },
  });
  assert.ok(blocked.error || blocked.result?.isError);
  const bootstrap = await rpc('tools/call', {
    _meta,
    name: 'memory_bootstrap',
    arguments: { max_tokens: 32 },
  });
  assert.ok(unpack(bootstrap).tokens_used <= 32);
  const preview = await rpc('tools/call', { _meta, name: 'memory_consolidate', arguments: {} });
  assert.equal(unpack(preview).dry_run, true);
  const denied = await rpc('tools/call', {
    _meta,
    name: 'memory_consolidate',
    arguments: { dry_run: false, operation_id: randomUUID() },
  });
  assert.ok(denied.error || denied.result?.isError);
});

test('legacy stdio client discovers twenty-three tools and exercises page and graph operations against native Notion payloads', async (t) => {
  const { rpc, send } = await launch(t, true);
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.result?.protocolVersion, '2025-11-25', JSON.stringify(init));
  send({ method: 'notifications/initialized' });
  const { result } = await rpc('tools/list');
  assert.deepEqual(
    result.tools.map((entry) => entry.name).sort(),
    [
      ...readTools,
      'kb_ingest_media',
      'kb_create_page',
      'kb_update_page',
      'kb_append_blocks',
      'kb_archive_page',
      'memory_arm_trigger',
      'memory_remember',
      'memory_supersede',
    ].sort(),
  );
  const call = async (name, args = {}) =>
    unpack(await rpc('tools/call', { name, arguments: args }));
  assert.equal((await call('kb_status')).writes_enabled, true);
  const create = {
    operation_id: randomUUID(),
    title: 'Analysis',
    blocks: [
      { type: 'heading_2', text: 'Observations' },
      { type: 'image', url: 'https://example.org/plot.png', caption: 'spectrogram' },
    ],
  };
  const created = await call('kb_create_page', create);
  assert.equal(created.cache_refreshed, true);
  assert.deepEqual(await call('kb_create_page', create), created);
  const page_id = created.page_id;
  const sync = await call('kb_sync', { force_full: true });
  assert.equal(sync.indexed, 1);
  const [match] = await call('kb_search', { query: 'spectrogram', modality: 'image' });
  assert.equal(match.page_id, page_id);
  assert.equal(match.url.split('#')[1], match.block_id.replaceAll('-', ''));
  const view = await call('kb_get_page', { page_id });
  assert.match(view.markdown, /## Observations/);
  assert.equal(view.media_assets[0].block_id, match.block_id);
  const guard = { page_id, expected_content_hash: view.source.content_hash };
  const empty = await rpc('tools/call', {
    name: 'kb_update_page',
    arguments: { ...guard, operation_id: randomUUID(), blocks: [] },
  });
  assert.ok(empty.error || empty.result?.isError);
  const update = {
    ...guard,
    operation_id: randomUUID(),
    blocks: [{ type: 'quote', text: 'new finding' }],
  };
  const changed = await call('kb_update_page', update);
  assert.equal(changed.cache_refreshed, true);
  assert.deepEqual(await call('kb_update_page', update), changed);
  const after = await call('kb_get_page', { page_id });
  assert.match(after.markdown, /> new finding/);
  assert.equal(after.media_assets.length, 1);
  const [heading] = await call('kb_search', { query: 'Observations' });
  assert.equal(heading.block_type, 'heading_2');
  assert.equal(heading.last_edited_time, after.source.last_edited_time);
  assert.equal(heading.content_hash, after.source.content_hash);
  const linked = randomUUID();
  const append = {
    page_id,
    target_block_id: heading.block_id,
    operation_id: randomUUID(),
    expected_content_hash: heading.content_hash,
    markdown: 'sectionneedle @[Follow-up](notion://page/' + linked + ')',
  };
  const receipt = await call('kb_append_blocks', append);
  assert.equal(receipt.blocksInserted, 1);
  assert.deepEqual(await call('kb_append_blocks', append), receipt);
  const [sectionHit] = await call('kb_search', { query: 'sectionneedle' });
  assert.deepEqual(sectionHit.heading_path, ['Observations']);
  const neighbors = await call('kb_get_neighbors', { page_id, depth: 2 });
  const mention = neighbors.edges.find((edge) => edge.edge_type === 'inline_mention');
  assert.equal(mention.to_page_id, linked);
  assert.equal(mention.source_block_id, sectionHit.block_id);
  assert.equal((await call('kb_status')).knowledge_edges, 1);
  const section = await call('kb_get_page', { page_id });
  const edit = {
    page_id,
    operation_id: randomUUID(),
    expected_content_hash: section.source.content_hash,
    markdown: section.body_markdown.replace('sectionneedle', 'editedneedle'),
  };
  const changedSection = await call('kb_update_page', edit);
  assert.equal(changedSection.blocksUpdated, 1);
  assert.equal(changedSection.blocksInserted + changedSection.blocksDeleted, 0);
  assert.deepEqual(await call('kb_search', { query: 'sectionneedle' }), []);
  const [editedHit] = await call('kb_search', { query: 'editedneedle' });
  assert.equal(editedHit.block_id, sectionHit.block_id);
  const beforeArchive = await call('kb_get_page', { page_id });
  const archive = {
    page_id,
    operation_id: randomUUID(),
    expected_content_hash: beforeArchive.source.content_hash,
  };
  const sweep = await call('kb_sync', { mode: 'tombstone_sweep', data_source_id: dataSource });
  assert.equal(sweep.pagesArchivedTombstoned, 0);
  const archived = await call('kb_archive_page', archive);
  assert.deepEqual(await call('kb_archive_page', archive), archived);
  assert.deepEqual(await call('kb_search', { query: 'spectrogram' }), []);
});
