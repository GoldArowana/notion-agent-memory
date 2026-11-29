import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import test from 'node:test';
import { AnalysisService } from '../dist/ai/analysis-service.js';
import { LocalFsVault } from '../dist/assets/vault.js';
import { workspace } from './sync-notion-fixture.mjs';

async function fixture(t) {
  const w = workspace(t);
  const pages = [w.page('Network'), w.page('Meeting')];
  const blocks = pages.map((p) =>
    w.block(p, 'image', {
      type: 'external',
      external: { url: 'https://example.test/diagram.png' },
      caption: [],
    }),
  );
  const { service, store } = w.start();
  await service.sync();
  const vault = new LocalFsVault(join(dirname(w.file), 'vault'));
  const path = join(dirname(w.file), 'source.png');
  const bytes = Buffer.from('A test provider reads the exact bytes returned by the vault.');
  const sha = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path, bytes);
  const saved = await vault.publish({
    path,
    sha256: sha,
    byteSize: bytes.length,
    mimeType: 'image/png',
    extension: 'png',
  });
  const blob = store.assets.putBlob({
    sha256: sha,
    byte_size: bytes.length,
    mime_type: 'image/png',
    storage_backend: 'local_fs',
    storage_key: saved.storageKey,
    public_or_cdn_url: null,
  });
  for (const b of blocks)
    assert.ok(store.assets.bindBlob(store.assets.getByBlock(b.id), blob, saved.persistentUri));
  let calls = 0;
  const control = {};
  const provider = {
    capabilities: { vision: true, asr: false },
    async analyzeVisualOrPdf(input) {
      calls++;
      assert.deepEqual(await readFile(input.path), bytes);
      await control.onCall?.(input);
      return {
        modality: 'image',
        provider_model: 'mock-vision',
        summary: 'network diagram',
        full_text: 'router ' + calls,
        extracted_tags: ['network'],
        structured_segments: [],
      };
    },
    async analyzeAudioOrVideo() {
      assert.fail();
    },
  };
  const engine = (db = store, overrides = {}) =>
    new AnalysisService({
      store: db,
      vault,
      provider,
      maxBytes: 1024,
      enableWrites: false,
      autoEnrichNotion: false,
      ...overrides,
    });
  return {
    w,
    pages,
    blocks,
    store,
    service,
    engine,
    provider,
    vault,
    blob,
    control,
    calls: () => calls,
  };
}

test('two independent analysis workers share one digest and capture concurrent force at its starting revision', async (t) => {
  const f = await fixture(t);
  const a = f.engine();
  const b = f.engine(f.w.start({ concurrent: true }).store);
  const first = { asset_id: f.blocks[0].id },
    second = { asset_id: f.blocks[1].id };
  const race = async (opts) => {
    const ready = Promise.withResolvers(),
      next = Promise.withResolvers();
    f.control.onCall = async () => {
      ready.resolve();
      await next.promise;
    };
    const one = a.analyzeAssets({ ...first, ...opts });
    await ready.promise;
    const two = b.analyzeAssets({ ...second, ...opts });
    next.resolve();
    const results = await Promise.all([one, two]);
    assert.equal(results[0].assetsAnalyzed + results[1].assetsAnalyzed, 1);
    assert.equal(results[0].cacheHitsBySha256 + results[1].cacheHitsBySha256, 1);
  };
  await race({});
  assert.equal(f.calls(), 1);
  await race({ force_reanalyze: true });
  assert.equal(f.calls(), 2);
  assert.equal(a.timeline(first).full_text, 'router 2');
  assert.equal(b.timeline(second).full_text, 'router 2');
});

test('concurrent force callers cannot pre-authorize a duplicate provider charge after a lost response', async (t) => {
  const f = await fixture(t);
  const one = f.engine();
  const two = f.engine(f.w.start({ concurrent: true }).store);
  const ready = Promise.withResolvers(),
    resume = Promise.withResolvers();
  f.control.onCall = async () => {
    ready.resolve();
    await resume.promise;
    throw new Error('Ambiguous HTTP outcome');
  };
  const a = one.analyzeAssets({ asset_id: f.blocks[0].id, force_reanalyze: true });
  await ready.promise;
  const b = two.analyzeAssets({ asset_id: f.blocks[1].id, force_reanalyze: true });
  resume.resolve();
  const results = await Promise.all([a, b]);
  assert.deepEqual(
    results.map((r) => r.requiresForceReanalyze),
    [true, true],
  );
  assert.equal(f.calls(), 1);
});

test('preflight failures from an instrumented provider leave the same operation eligible for a normal retry', async (t) => {
  const f = await fixture(t);
  let canSend = false;
  const provider = {
    ...f.provider,
    reportsDispatch: true,
    async analyzeVisualOrPdf(input) {
      if (!canSend) throw new Error('Local file preparation error');
      input.beforeRequest();
      return f.provider.analyzeVisualOrPdf(input);
    },
  };
  const engine = f.engine(undefined, { provider });
  const target = { asset_id: f.blocks[0].id };
  const failed = await engine.analyzeAssets(target);
  assert.equal(failed.failed, 1);
  assert.equal(failed.requiresForceReanalyze, undefined);
  assert.equal(f.store.perception.dispatchId(f.blob.sha256), null);
  canSend = true;
  assert.equal((await engine.analyzeAssets(target)).assetsAnalyzed, 1);
  assert.equal(f.calls(), 1);
});

test('an uncertain inference survives process restart and only an explicit force submits another request', async (t) => {
  const f = await fixture(t);
  let original = f.engine();
  f.control.onCall = () => {
    throw new Error('provider body containing a private value');
  };
  const target = { asset_id: f.blocks[0].id };
  assert.equal((await original.analyzeAssets(target)).requiresForceReanalyze, true);
  original = f.engine(f.w.start().store);
  delete f.control.onCall;
  const refused = await original.analyzeAssets(target);
  assert.equal(refused.failed, 1);
  assert.equal(refused.requiresForceReanalyze, true);
  assert.equal(f.calls(), 1);
  assert.equal(
    (await original.analyzeAssets({ ...target, force_reanalyze: true })).assetsAnalyzed,
    1,
  );
  assert.equal(f.calls(), 2);
  assert.equal((await original.analyzeAssets(target)).cacheHitsBySha256, 1);
});

test('local-only media has a scoped timeline and writeback is never attempted for a missing native block', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  f.store.assets.saveLocal({
    asset_id: id,
    page_id: f.pages[0].id,
    blob: f.blob,
    persistent_uri: f.vault.persistentUri(f.blob.storage_key),
    filename: 'diagram.png',
    caption: 'private',
    modality: 'image',
  });
  const a = f.engine(undefined, {
    enableWrites: true,
    autoEnrichNotion: true,
    enrich: () => assert.fail('cannot enrich without a block'),
  });
  assert.equal((await a.analyzeAssets({ asset_id: id })).assetsAnalyzed, 1);
  const local = a.timeline({ asset_id: id });
  assert.equal(local.block_id, null);
  assert.equal(local.full_text, 'router 1');
  await assert.rejects(
    a.analyzeAssets({ asset_id: id, writeback_to_notion: true }),
    /no Notion block/,
  );
  await assert.rejects(
    f.engine().analyzeAssets({ asset_id: f.blocks[1].id, writeback_to_notion: true }),
    /writeback requires/,
  );
  f.w.denied.add(f.pages[0].id);
  await f.service.sync({ page_id: f.pages[0].id });
  assert.throws(() => a.timeline({ asset_id: id }), /active index/);
});

test('withdrawn page and corrupted vault bytes cannot create an extraction or a companion', async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  f.control.onCall = async () => {
    started.resolve();
    await finish.promise;
  };
  const a = f.engine(undefined, {
    enableWrites: true,
    autoEnrichNotion: true,
    enrich: () => assert.fail('revoked binding'),
  });
  const reading = a.analyzeAssets({ asset_id: f.blocks[0].id });
  await started.promise;
  f.w.denied.add(f.pages[0].id);
  await f.service.sync({ page_id: f.pages[0].id });
  finish.resolve();
  assert.equal((await reading).assetsAnalyzed, 0);
  assert.equal(f.store.perception.get(f.blob.sha256), null);
  delete f.control.onCall;
  const file = new URL(f.vault.persistentUri(f.blob.storage_key));
  await writeFile(file, Buffer.alloc(f.blob.byte_size));
  const result = await a.analyzeAssets({ asset_id: f.blocks[1].id, force_reanalyze: true });
  assert.equal(result.failed, 1);
  assert.equal(f.calls(), 1);
});
