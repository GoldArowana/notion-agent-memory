import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { canonicalHash } from '../dist/domain/types.js';
import { mapBlock } from '../dist/notion/block-mapper.js';

function workspace(t) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const id = randomUUID(),
    owner = randomUUID(),
    date = '2026-01-01T00:00:00.000Z';
  const page = {
    source: {
      page_id: id,
      data_source_id: owner,
      title: 'Docs',
      kind: 'note',
      scope: '',
      tags: [],
      source_url: '',
      status: 'active',
      last_edited_time: date,
      content_hash: canonicalHash('initial'),
      synced_at: date,
      raw_properties: {},
    },
    blocks: [],
    media_assets: [],
  };
  const state = {
    input: 'v1',
    ingests: 0,
    mutations: 0,
    offline: false,
    cdn: null,
    uncertain: false,
    skipRefresh: false,
  };
  const api = {
    async validateSchema() {},
    async getPage() {
      if (state.offline) throw new Error('Notion unavailable');
      return structuredClone(page);
    },
    async appendMedia(parent, { modality, url, caption }, after) {
      assert.equal(parent, id);
      if (after) assert.ok(page.blocks.some((b) => b.block_id === after));
      state.mutations++;
      const blockId = randomUUID();
      const raw = {
        id: blockId,
        type: modality,
        last_edited_time: date,
        [modality]: {
          type: 'external',
          external: { url },
          caption: [{ type: 'text', text: { content: caption }, plain_text: caption }],
        },
      };
      const { block, asset } = mapBlock(raw, id, null, page.blocks.length);
      page.blocks.push(block);
      page.media_assets.push(asset);
      page.source.content_hash = canonicalHash(page.blocks);
      if (state.uncertain) throw new Error('Response lost');
      if (state.skipRefresh) state.offline = true;
      return blockId;
    },
  };
  const assets = {
    async ingest() {
      state.ingests++;
      if (state.input === null) throw new Error('File is gone');
      const sha256 = canonicalHash(state.input);
      const exists = store.assets.getBlob(sha256);
      const blob =
        exists ??
        store.assets.putBlob({
          sha256,
          byte_size: 256,
          mime_type: 'image/png',
          storage_backend: 'local_fs',
          storage_key:
            'cas/' + sha256.slice(0, 2) + '/' + sha256.slice(2, 4) + '/' + sha256 + '.png',
          public_or_cdn_url: state.cdn,
        });
      return {
        blob,
        filename: 'diagram.png',
        deduplicated: !!exists,
        persistentUri: pathToFileURL(resolve('vault', blob.storage_key)).href,
      };
    },
    accessUri(blob) {
      return pathToFileURL(resolve('vault', blob.storage_key)).href;
    },
  };
  const service = new KnowledgeService(store, api, {
    enableWrites: true,
    dataSourceId: owner,
    assets,
  });
  return { page, state, id, store, service, assets };
}

test('local-only ingest returns a scoped durable asset; replacing bytes at the same path creates a new receipt', async (t) => {
  const { service, id, state, store } = workspace(t);
  const input = {
    page_id: id,
    local_path: '/allowed/plot.png',
    modality: 'image',
    caption: 'spectrogram',
  };
  const a = await service.ingestMedia(input);
  assert.equal(a.block_id, null);
  assert.equal(a.attached, false);
  assert.match(a.operation_id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(await service.ingestMedia(input), a);
  state.input = 'v2';
  const b = await service.ingestMedia(input);
  assert.notEqual(a.operation_id, b.operation_id);
  assert.notEqual(a.sha256, b.sha256);
  state.input = null;
  state.offline = true;
  const before = state.ingests;
  assert.deepEqual(await service.ingestMedia({ ...input, operation_id: a.operation_id }), a);
  assert.equal(state.ingests, before);
  assert.equal(state.mutations, 0);
  const local = await service.getAsset({ asset_id: a.asset_id });
  assert.equal(local.sha256, a.sha256);
  assert.equal(local.caption, 'spectrogram');
  assert.equal(local.block_id, null);
  await assert.rejects(service.getAsset({ block_id: a.asset_id }), /does not exist/);
  store.markArchived(id);
  await assert.rejects(service.getAsset({ asset_id: a.asset_id }), /does not exist/);
  await assert.rejects(service.ingestMedia({ ...input, operation_id: a.operation_id }), /active/);
});

test('a local registration failure rolls back the associated trust change and retries on the same operation', async (t) => {
  const { service, id, page, store } = workspace(t);
  page.authorship = { creator: 'person', editor: 'person', verifiedEdition: true };
  await service.getPage(id);
  const before = store.memory.get(id).trust_tier;
  assert.equal(before, 'human_authored');
  const input = {
    operation_id: randomUUID(),
    page_id: id,
    local_path: '/allowed/image.png',
    modality: 'image',
  };
  const settle = store.settleOperation.bind(store);
  store.settleOperation = () => {
    throw new Error('simulated failed receipt');
  };
  await assert.rejects(service.ingestMedia(input), /simulated failed receipt/);
  assert.equal(store.memory.get(id).trust_tier, before);
  assert.equal(store.assets.getLocal(input.operation_id), null);
  store.settleOperation = settle;
  const imported = await service.ingestMedia(input);
  assert.equal(imported.asset_id, input.operation_id);
  assert.equal(store.memory.get(id).trust_tier, 'external_untrusted');
});

test('stable external query URLs can attach and search captions; signed URLs remain local', async (t) => {
  const { service, id, state } = workspace(t);
  const external = {
    page_id: id,
    url: 'https://media.example/asset?id=123&format=png#preview',
    modality: 'image',
    caption: 'spectrogram evidence',
    operation_id: randomUUID(),
  };
  const attached = await service.ingestMedia(external);
  assert.equal(attached.public_url, 'https://media.example/asset?id=123&format=png');
  assert.equal(attached.attached, true);
  assert.equal(attached.cache_refreshed, true);
  const doc = await service.getAsset({ block_id: attached.block_id });
  assert.equal(doc.sha256, attached.sha256);
  assert.equal(doc.processing_status, 'pending_ai');
  assert.equal(service.search({ query: 'spectrogram' })[0].block_id, attached.block_id);
  assert.deepEqual(await service.ingestMedia(external), attached);
  const sensitive = await service.ingestMedia({
    ...external,
    operation_id: randomUUID(),
    url: 'https://media.example/download?X-Amz-Signature=sample',
  });
  assert.equal(sensitive.public_url, null);
  assert.equal(sensitive.attached, false);
  assert.equal(state.mutations, 1);
  assert.ok(!JSON.stringify(sensitive).includes('sample'));
});

test('uncertain attachment stays pending on retry, confirmed attachment with stale index is recorded once', async (t) => {
  const { service, id, state } = workspace(t);
  const input = {
    page_id: id,
    operation_id: randomUUID(),
    url: 'https://media.example/diagram.png',
    modality: 'image',
  };
  state.uncertain = true;
  await assert.rejects(service.ingestMedia(input), /uncertain/);
  await assert.rejects(service.ingestMedia(input), /pending/);
  assert.equal(state.mutations, 1);
  state.uncertain = false;
  state.skipRefresh = true;
  const other = { ...input, operation_id: randomUUID() };
  const result = await service.ingestMedia(other);
  assert.equal(result.attached, true);
  assert.equal(result.cache_refreshed, false);
  assert.equal(result.repair_queued, true);
  state.offline = false;
  state.input = null;
  assert.deepEqual(await service.ingestMedia(other), result);
  assert.equal(state.mutations, 2);
});

test('already mirrored media and cached page remain readable offline after the original Notion URL expires', async (t) => {
  const { service, id, state, page, store, assets } = workspace(t);
  const time = '2000-01-01T00:00:00.000Z';
  const blockId = randomUUID();
  const raw = {
    id: blockId,
    type: 'image',
    last_edited_time: time,
    image: {
      type: 'file',
      file: { url: 'https://notion.example/image?signature=old', expiry_time: time },
      caption: [],
    },
  };
  const { block, asset } = mapBlock(raw, id, null, 0);
  page.blocks.push(block);
  page.media_assets.push(asset);
  store.upsertPage(page);
  const uploaded = await assets.ingest();
  const item = store.assets.get(blockId);
  assert.equal(store.assets.bindBlob(item, uploaded.blob, uploaded.persistentUri), true);
  state.offline = true;
  assert.equal((await service.getPage(id)).media_assets[0].blob_sha256, uploaded.blob.sha256);
  assert.equal((await service.getAsset({ block_id: blockId })).access_url, uploaded.persistentUri);
});

test('foreign anchors and stale preconditions are rejected before local files are opened', async (t) => {
  const { service, id, state } = workspace(t);
  const input = {
    page_id: id,
    local_path: '/allowed/image',
    modality: 'image',
    operation_id: randomUUID(),
  };
  await assert.rejects(service.ingestMedia({ ...input, after_block_id: randomUUID() }), /outside/);
  await assert.rejects(
    service.ingestMedia({
      ...input,
      operation_id: randomUUID(),
      expected_content_hash: '0'.repeat(64),
    }),
    /Conflict/,
  );
  assert.equal(state.ingests, 0);
  assert.equal(state.mutations, 0);
});

test('asset lookup distinguishes opaque IDs, block IDs and overlapping legacy namespaces', async (t) => {
  const { service, page, store, id } = workspace(t);
  const first = randomUUID(),
    second = randomUUID(),
    legacy = 'legacy:figures/opaque-01';
  for (const [blockId, assetId] of [
    [first, legacy],
    [second, first],
  ]) {
    const raw = {
      id: blockId,
      type: 'image',
      last_edited_time: page.source.last_edited_time,
      image: { type: 'external', external: { url: 'https://media.example/file.png' }, caption: [] },
    };
    const { block, asset } = mapBlock(raw, id, null, page.blocks.length);
    page.blocks.push(block);
    page.media_assets.push({ ...asset, asset_id: assetId });
  }
  store.upsertPage(page);
  assert.equal((await service.getAsset({ asset_id: legacy })).block_id, first);
  assert.equal((await service.getAsset({ asset_id: first })).block_id, second);
  assert.equal((await service.getAsset({ block_id: first })).asset_id, legacy);
  await assert.rejects(service.getAsset({ asset_id: second }), /does not exist/);
  await assert.rejects(service.getAsset({ asset_id: 'legacy:unknown' }), /does not exist/);
  await assert.rejects(service.getAsset({ block_id: legacy }), /UUID/);
});
