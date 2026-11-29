import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9eAbkAAAAASUVORK5CYII=',
  'base64',
);
const sha = createHash('sha256').update(png).digest('hex');
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'asset-acceptance', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function fixture(t, caseName) {
  const dir = await mkdtemp(join(tmpdir(), 'notion-vault-'));
  const input = join(dir, 'input'),
    path = join(input, 'image.png'),
    cache = join(dir, 'knowledge.sqlite');
  await mkdir(input);
  await writeFile(path, png);
  await writeFile(join(dir, 'events.jsonl'), '');
  const sourceId = randomUUID(),
    pages = ['expired', 'rejected'].map((initial) => ({
      page: randomUUID(),
      block: randomUUID(),
      initial,
    }));
  const children = new Set();
  t.after(async () => {
    for (const child of children) await child.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(KB_|NOTION_|NODE_OPTIONS$)/i.test(k)),
  );
  Object.assign(env, {
    NOTION_TOKEN: 'fixture-notion',
    NOTION_DATA_SOURCE_ID: sourceId,
    KB_CACHE_PATH: cache,
    KB_ASSET_DIR: join(dir, 'vault'),
    KB_INGEST_ROOTS: input,
    KB_ENABLE_WRITES: 'true',
    ASSET_TEST_FIXTURE: JSON.stringify({ caseName, dir, sourceId, pages }),
  });
  if (caseName === 'cdn')
    Object.assign(env, {
      KB_S3_ENDPOINT: 'https://objects.invalid',
      KB_S3_REGION: 'auto',
      KB_S3_BUCKET: 'media',
      KB_S3_ACCESS_KEY_ID: 'test-key',
      KB_S3_SECRET_ACCESS_KEY: 'test-secret',
      KB_S3_PUBLIC_BASE_URL: 'https://cdn.invalid',
    });
  function launch(worker = false) {
    const processHandle = spawn(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--import',
        new URL('./asset-runtime-fixture.mjs', import.meta.url).href,
        fileURLToPath(new URL('../dist/index.js', import.meta.url)),
        ...(worker ? ['--sync-worker'] : []),
      ],
      {
        env: { ...env, KB_BACKGROUND_SYNC_INTERVAL_SECONDS: worker ? '86400' : '0' },
        stdio: [worker ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const closed = once(processHandle, 'close');
    let stderr = '';
    processHandle.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-3000);
    });
    const lines = createInterface({ input: processHandle.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const cli = {
      processHandle,
      stderr: () => stderr,
      async stop() {
        if (!children.delete(cli)) return;
        if (processHandle.exitCode === null && processHandle.signalCode === null) {
          if (worker) processHandle.kill();
          else processHandle.stdin.end();
        }
        const timer = setTimeout(() => processHandle.kill(), 3000);
        try {
          const [code] = await closed;
          if (!worker) assert.equal(code, 0, stderr);
        } finally {
          clearTimeout(timer);
        }
      },
      async call(name, args = {}) {
        const request = {
          jsonrpc: '2.0',
          id: ++id,
          method: 'tools/call',
          params: { _meta: meta, name, arguments: args },
        };
        processHandle.stdin.write(JSON.stringify(request) + '\n');
        for (;;) {
          const line = await lines.next();
          assert.ok(!line.done, 'MCP exited before replying: ' + stderr);
          const reply = JSON.parse(line.value);
          if (reply.id !== request.id) continue;
          if (reply.error || reply.result.isError)
            throw Error(reply.error?.message ?? reply.result.content[0].text);
          return JSON.parse(reply.result.content[0].text);
        }
      },
    };
    children.add(cli);
    return cli;
  }
  return {
    dir,
    path,
    cache,
    pages,
    launch,
    async events() {
      return (await readFile(join(dir, 'events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    },
  };
}

test('stdio local-only ingest is retrievable by asset ID and respects input roots without adding a fake Notion block', async (t) => {
  const f = await fixture(t, 'local'),
    cli = f.launch();
  const { page_id } = await cli.call('kb_create_page', {
    operation_id: randomUUID(),
    title: 'Local vault',
  });
  const args = {
    page_id,
    operation_id: randomUUID(),
    modality: 'image',
    caption: 'localfigure',
    local_path: f.path,
  };
  const outside = join(f.dir, 'outside.png');
  await writeFile(outside, png);
  await assert.rejects(
    cli.call('kb_ingest_media', { ...args, local_path: outside, operation_id: randomUUID() }),
  );
  assert.equal((await cli.call('kb_status')).vault.totalBlobs, 0);
  const receipt = await cli.call('kb_ingest_media', args);
  assert.equal(receipt.attached, false);
  assert.equal(receipt.block_id, null);
  assert.equal(receipt.sha256, sha);
  assert.deepEqual(await cli.call('kb_ingest_media', args), receipt);
  const asset = await cli.call('kb_get_asset', { asset_id: receipt.asset_id });
  assert.equal(asset.mime_type, 'image/png');
  assert.equal(asset.byte_size, png.length);
  assert.deepEqual(await readFile(fileURLToPath(asset.persistent_uri)), png);
  assert.equal((await cli.call('kb_get_page', { page_id })).outline.length, 0);
  assert.deepEqual((await cli.call('kb_status')).vault, {
    totalBlobs: 1,
    totalVaultBytes: png.length,
    pendingMirrorCount: 0,
  });
  const view = await cli.call('kb_get_page', { page_id });
  await cli.call('kb_archive_page', {
    operation_id: randomUUID(),
    page_id,
    expected_content_hash: view.source.content_hash,
  });
  await assert.rejects(cli.call('kb_get_asset', { asset_id: receipt.asset_id }));
});

test('stdio ingest publishes one signed object, attaches a native CDN image at the anchor, and indexes its caption', async (t) => {
  const f = await fixture(t, 'cdn'),
    cli = f.launch();
  const { page_id } = await cli.call('kb_create_page', {
    operation_id: randomUUID(),
    title: 'Figures',
    blocks: [
      { type: 'paragraph', text: 'beforeanchor' },
      { type: 'paragraph', text: 'afteranchor' },
    ],
  });
  const [anchor] = await cli.call('kb_search', { query: 'beforeanchor' });
  const args = {
    page_id,
    operation_id: randomUUID(),
    after_block_id: anchor.block_id,
    local_path: f.path,
    modality: 'image',
    caption: 'spectrumfigure',
  };
  const receipt = await cli.call('kb_ingest_media', args);
  assert.equal(receipt.attached, true);
  assert.equal(receipt.sha256, sha);
  assert.deepEqual(await cli.call('kb_ingest_media', args), receipt);
  const [hit] = await cli.call('kb_search', { query: args.caption, modality: 'image' });
  assert.equal(hit.block_id, receipt.block_id);
  const view = await cli.call('kb_get_page', { page_id });
  assert.deepEqual(
    view.outline.map((b) => b.block_type),
    ['paragraph', 'image', 'paragraph'],
  );
  assert.equal(view.outline[1].block_id, hit.block_id);
  const asset = await cli.call('kb_get_asset', { block_id: hit.block_id });
  assert.equal(asset.processing_status, 'mirrored');
  assert.equal(asset.sha256, sha);
  assert.equal(new URL(asset.original_url).origin, 'https://cdn.invalid');
  assert.equal(new URL(asset.notion_url).hash, '#' + hit.block_id.replaceAll('-', ''));
  const signed = new URL(asset.access_url);
  assert.equal(signed.hostname, 'objects.invalid');
  assert.match(signed.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
  assert.equal((await cli.call('kb_status')).vault.pendingMirrorCount, 0);
  assert.deepEqual(await f.events(), [{ event: 'put', sha }]);
});

test('standalone worker resumes queued bindings, renews expired or rejected URLs, and stores one file for two pages', async (t) => {
  const f = await fixture(t, 'worker'),
    mcp = f.launch();
  const sync = await mcp.call('kb_sync');
  assert.equal(sync.vault.pendingMirrorCount, 2);
  assert.deepEqual(await f.events(), [], 'text sync must not fetch media');
  await mcp.stop();
  const worker = f.launch(true);
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    const count = db.prepare(
      "SELECT count(*) AS n FROM sync_jobs WHERE job_type='mirror_asset' AND status='completed'",
    );
    const end = Date.now() + 12000;
    while (count.get().n < 2 && Date.now() < end) {
      assert.equal(worker.processHandle.exitCode, null, worker.stderr());
      await delay(30);
    }
    assert.equal(
      count.get().n,
      2,
      JSON.stringify(db.prepare('SELECT job_type,status,last_error FROM sync_jobs').all()) +
        worker.stderr(),
    );
    const blob = db.prepare('SELECT * FROM asset_blobs').all();
    assert.equal(blob.length, 1);
    assert.equal(blob[0].sha256, sha);
    assert.equal(blob[0].byte_size, png.length);
    const bindings = db.prepare('SELECT * FROM media_assets ORDER BY block_id').all();
    assert.equal(bindings.length, 2);
    for (const asset of bindings) {
      assert.equal(asset.processing_status, 'mirrored');
      assert.equal(asset.blob_sha256, sha);
      assert.equal(new URL(asset.original_url).searchParams.get('fixture'), 'fresh');
    }
    const files = await readdir(join(f.dir, 'vault', 'cas'), {
      recursive: true,
      withFileTypes: true,
    });
    assert.equal(files.filter((x) => x.isFile()).length, 1);
    assert.deepEqual(await readFile(join(f.dir, 'vault', blob[0].storage_key)), png);
    const events = await f.events();
    assert.deepEqual(
      events
        .filter((e) => e.event === 'refresh')
        .map((e) => e.block)
        .sort(),
      f.pages.map((p) => p.block).sort(),
    );
    assert.deepEqual(
      events
        .filter((e) => e.event === 'download')
        .map((e) => e.revision)
        .sort(),
      ['fresh', 'fresh', 'rejected'],
    );
  } finally {
    db.close();
  }
});
test('immediate MCP mirror returns scoped transfer and dedup counts, then drains an empty queue', async (t) => {
  const f = await fixture(t, 'worker');
  const mcp = f.launch();
  await mcp.call('kb_sync');
  const [expired, rejected] = f.pages;
  const first = await mcp.call('kb_mirror_assets', { page_id: expired.page });
  assert.deepEqual(first, {
    assetsMirrored: 1,
    deduplicatedHits: 0,
    refreshedExpiredUrls: 1,
    bytesTransferred: png.length,
    failed: 0,
  });
  assert.equal((await mcp.call('kb_status')).vault.pendingMirrorCount, 1);
  const second = await mcp.call('kb_mirror_assets', { asset_id: rejected.block });
  assert.deepEqual(second, { ...first, deduplicatedHits: 1 });
  const a = await mcp.call('kb_get_asset', { block_id: expired.block });
  const b = await mcp.call('kb_get_asset', { asset_id: rejected.block });
  assert.equal(a.persistent_uri, b.persistent_uri);
  assert.deepEqual(await mcp.call('kb_mirror_assets'), {
    assetsMirrored: 0,
    deduplicatedHits: 0,
    refreshedExpiredUrls: 0,
    bytesTransferred: 0,
    failed: 0,
  });
});
