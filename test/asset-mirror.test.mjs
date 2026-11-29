import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AssetMirrorService } from '../dist/assets/mirror-service.js';
import { DownloadHttpError } from '../dist/assets/safe-download.js';
import { LocalFsVault, S3CompatibleVault } from '../dist/assets/vault.js';
import { workspace } from './sync-notion-fixture.mjs';

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XzFdwAAAAASUVORK5CYII=',
  'base64',
);
const sha = createHash('sha256').update(image).digest('hex');
const origin = 'https://media.example.test/';
const valid = '2099-01-01T00:00:00.000Z';
const expired = '2001-01-01T00:00:00.000Z';

test('manual mirror accepts opaque asset IDs while workers resolve an overlapping UUID strictly as a block ID', async (t) => {
  const w = workspace(t);
  const first = external(w, w.page('One'), origin + 'one');
  const second = external(w, w.page('Two'), origin + 'two');
  const { service, store } = w.start();
  await service.sync();
  const old = new DatabaseSync(w.file);
  try {
    const rename = old.prepare('UPDATE media_assets SET asset_id=? WHERE block_id=?');
    rename.run('legacy:figure-A', first.id);
    rename.run(first.id, second.id);
  } finally {
    old.close();
  }
  const requested = [];
  const worker = mirror(w, store, {
    download: async (url) => {
      requested.push(url);
      return downloaded(url);
    },
  });
  await assert.rejects(worker.mirrorAssets({ asset_id: '' }));
  await assert.rejects(worker.mirrorAssets({ page_id: '' }));
  await assert.rejects(worker.mirrorAssets({ asset_id: second.id }));
  assert.equal((await worker.mirrorAssets({ asset_id: 'legacy:figure-A' })).assetsMirrored, 1);
  assert.deepEqual(requested, [origin + 'one']);
  assert.equal(store.assets.getByBlock(first.id).blob_sha256, sha);
  assert.equal(store.assets.getByBlock(second.id).blob_sha256, null);
  assert.equal((await worker.mirrorAssets({ asset_id: first.id })).assetsMirrored, 1);
  assert.deepEqual(requested, [origin + 'one', origin + 'two']);
  assert.equal(store.assets.getByBlock(second.id).blob_sha256, sha);
});

test('archival during transfer cannot persist a revoked asset; restoration queues a fresh mirror', async (t) => {
  const w = workspace(t);
  const page = w.page('Restored');
  const asset = external(w, page, origin + 'media');
  const { service, store } = w.start();
  await service.sync();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const before = mirror(w, store, {
    download: async (url) => {
      started.resolve();
      await release.promise;
      return downloaded(url);
    },
  }).mirrorAssets({ asset_id: asset.id });
  await started.promise;
  w.denied.add(page.id);
  assert.equal((await service.sync({ page_id: page.id })).pagesArchivedTombstoned, 1);
  release.resolve();
  assert.equal((await before).assetsMirrored, 0);
  assert.equal(store.assets.metrics().totalBlobs, 0);
  assert.equal(store.assets.get(asset.id), null);
  w.denied.delete(page.id);
  assert.equal((await service.sync({ page_id: page.id })).pagesUpdated, 1);
  assert.equal((await mirror(w, store).mirrorAssets()).assetsMirrored, 1);
  assert.equal(store.assets.get(asset.id).blob_sha256, sha);
});

test('a deduplicated ingest uses the currently configured public CDN and does not republish the object', async (t) => {
  const w = workspace(t);
  const { store } = w.start();
  const requests = [];
  const client = (publicBaseUrl) =>
    mirror(w, store, {
      vault: new S3CompatibleVault({
        endpoint: 'https://objects.example.test',
        bucket: 'assets',
        accessKeyId: 'test',
        secretAccessKey: 'fixture',
        publicBaseUrl,
        fetch: async (_url, init) => {
          requests.push(init.method);
          if (init.method === 'HEAD') return new Response(null, { status: 404 });
          assert.equal(init.method, 'PUT');
          for await (const chunk of new Response(init.body).body) assert.ok(chunk.length);
          return new Response(null, { status: 200 });
        },
      }),
    });
  for (const publicBaseUrl of [
    undefined,
    'https://cdn.example.test/media/',
    'https://new.example.test/',
    undefined,
  ]) {
    const record = await client(publicBaseUrl).ingest({
      url: origin + 'picture',
      modality: 'image',
    });
    assert.equal(
      record.blob.public_or_cdn_url,
      publicBaseUrl ? new URL(record.blob.storage_key, publicBaseUrl).href : null,
    );
    assert.equal(store.assets.getBlob(sha).public_or_cdn_url, record.blob.public_or_cdn_url);
  }
  assert.deepEqual(requests, ['HEAD', 'PUT']);
});
function downloaded(url, bytes = image) {
  return {
    url,
    body: Readable.from([bytes.subarray(0, 7), bytes.subarray(7)]),
    contentType: 'image/png',
  };
}
function external(w, page, url) {
  return w.block(page, 'image', { type: 'external', external: { url }, caption: [] });
}
function hosted(w, page, name, expiry) {
  return w.block(page, 'image', {
    type: 'file',
    file: { url: origin + name + '?sig=old', expiry_time: expiry },
    caption: [],
  });
}
function mirror(
  w,
  store,
  {
    vault = new LocalFsVault(join(dirname(w.file), 'vault')),
    refreshBlock,
    download,
    maxBytes = 1024,
  } = {},
) {
  return new AssetMirrorService({
    store,
    vault,
    refreshBlock: refreshBlock ?? (() => assert.fail('unexpected URL refresh')),
    stageOptions: {
      stagingDir: join(dirname(w.file), 'stage'),
      maxBytes,
      download: download ?? (async (url) => downloaded(url)),
    },
  });
}

test('expired and rejected hosted URLs refresh in place, with two successful downloads and one physical CAS object', async (t) => {
  const w = workspace(t);
  const a = hosted(w, w.page('expired'), 'a', expired);
  const b = hosted(w, w.page('forbidden'), 'b', valid);
  const { service, store } = w.start();
  await service.sync();
  const refreshes = [],
    requests = [];
  const worker = mirror(w, store, {
    refreshBlock: async (asset) => {
      refreshes.push(asset.block_id);
      return { original_url: asset.original_url.replace('old', 'fresh'), url_expires_at: valid };
    },
    download: async (url) => {
      requests.push(url);
      if (url.includes('b?sig=old')) throw new DownloadHttpError(403);
      return downloaded(url);
    },
  });
  assert.deepEqual(await worker.mirrorAssets(), {
    assetsMirrored: 2,
    deduplicatedHits: 1,
    refreshedExpiredUrls: 2,
    bytesTransferred: 2 * image.length,
    failed: 0,
  });
  assert.deepEqual(new Set(refreshes), new Set([a.id, b.id]));
  assert.equal(requests.length, 3);
  assert.ok(!requests.includes(origin + 'a?sig=old'));
  for (const id of [a.id, b.id]) {
    const row = store.assets.get(id);
    assert.equal(row.blob_sha256, sha);
    assert.equal(row.processing_status, 'pending_ai');
    assert.equal(row.url_expires_at, valid);
    assert.ok(row.original_url.endsWith('fresh'));
    assert.deepEqual(await readFile(fileURLToPath(row.persistent_uri)), image);
  }
  assert.equal(store.assets.metrics().totalBlobs, 1);
  const files = await readdir(dirname(fileURLToPath(store.assets.get(a.id).persistent_uri)));
  assert.equal(files.length, 1);
  assert.equal((await worker.mirrorAssets()).assetsMirrored, 0);
  assert.deepEqual(await readdir(join(dirname(w.file), 'stage')), []);
});

test('a forbidden external origin keeps its reference and retries only on request or queue backoff', async (t) => {
  const w = workspace(t);
  const url = origin + 'provider?signature=private-test-signature';
  const asset = external(w, w.page('external'), url);
  const { service, store } = w.start();
  await service.sync();
  let blocked = true;
  const worker = mirror(w, store, {
    download: async (uri) => {
      if (blocked) throw new Error('network failure on ' + uri);
      return downloaded(uri);
    },
  });
  assert.equal((await worker.mirrorAssets()).failed, 1);
  const row = store.assets.get(asset.id);
  assert.equal(row.original_url, url);
  assert.equal(row.blob_sha256, null);
  assert.equal(row.processing_status, 'failed');
  assert.equal(row.mirror_attempts, 1);
  assert.doesNotMatch(row.last_error, /signature|provider/);
  assert.equal(store.jobs.counts().queued, 1);
  blocked = false;
  const result = await worker.mirrorAssets({ asset_id: asset.id });
  assert.equal(result.assetsMirrored, 1);
  assert.equal(store.assets.get(asset.id).mirror_attempts, 2);
  assert.equal(store.assets.get(asset.id).last_error, null);
});

test('two cache connections publishing the same digest stream it to the vault once; namespace changes fail closed', async (t) => {
  const w = workspace(t);
  const a = external(w, w.page('A'), origin + 'photo-a');
  const b = external(w, w.page('B'), origin + 'photo-b');
  const one = w.start(),
    two = w.start({ concurrent: true });
  await one.service.sync();
  const writing = Promise.withResolvers(),
    allow = Promise.withResolvers(),
    contested = Promise.withResolvers();
  const v = new LocalFsVault(join(dirname(w.file), 'vault'));
  const save = v.publish.bind(v);
  let writes = 0;
  v.publish = async (file) => {
    writes++;
    writing.resolve();
    await allow.promise;
    return save(file);
  };
  const first = mirror(w, one.store, { vault: v }).mirrorAssets({ asset_id: a.id });
  await writing.promise;
  const claim = two.store.assets.claimBlob.bind(two.store.assets);
  two.store.assets.claimBlob = (...args) => {
    const acquired = claim(...args);
    if (!acquired) contested.resolve();
    return acquired;
  };
  const second = mirror(w, two.store, { vault: v }).mirrorAssets({ asset_id: b.id });
  await contested.promise;
  allow.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(writes, 1);
  assert.deepEqual(
    results.map((r) => r.assetsMirrored),
    [1, 1],
  );
  assert.equal(
    results.reduce((n, r) => n + r.deduplicatedHits, 0),
    1,
  );
  const blob = two.store.assets.getBlob(sha);
  assert.throws(() =>
    mirror(w, two.store, { vault: new LocalFsVault(join(dirname(w.file), 'another')) }).accessUri(
      blob,
    ),
  );
});

test('an in-flight response cannot bind old media after a block changes; streamed size failures remove staging files', async (t) => {
  const w = workspace(t);
  const page = w.page('Replacement');
  const asset = external(w, page, origin + 'old');
  const { service, store } = w.start();
  await service.sync();
  const started = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const worker = mirror(w, store, {
    download: async (url) => {
      if (url.endsWith('old')) {
        started.resolve();
        await resume.promise;
      }
      return downloaded(url);
    },
  });
  const active = worker.mirrorAssets({ asset_id: asset.id });
  await started.promise;
  asset.image.external.url = origin + 'new';
  await service.sync({ page_id: page.id });
  resume.resolve();
  await active;
  const current = store.assets.get(asset.id);
  assert.equal(current.original_url, origin + 'new');
  assert.equal(current.blob_sha256, null);
  assert.equal(store.assets.metrics().totalBlobs, 0);
  const guarded = mirror(w, store, { maxBytes: 8 });
  const failed = await guarded.mirrorAssets({ page_id: page.id });
  assert.equal(failed.failed, 1);
  assert.equal(failed.bytesTransferred, image.length);
  assert.equal(store.assets.get(asset.id).processing_status, 'failed');
  assert.deepEqual(await readdir(join(dirname(w.file), 'stage')), []);
});
