import { restoreV3MediaSchema, restoreV4PerceptionSchema } from './asset-migration-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initialize } from '../dist/storage/schema.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { tokenize } from '../dist/storage/segmenter.js';

function id(n) {
  return '91000000-0000-4000-a000-' + String(n).padStart(12, '0');
}
const now = '2026-05-05T05:05:05.000Z';
function page(n, texts, fields = {}) {
  const pageId = id(n);
  return {
    source: {
      page_id: pageId,
      data_source_id: id(90),
      title: 'Learning log',
      kind: 'note',
      scope: 'work',
      tags: ['tech'],
      source_url: 'https://www.notion.so/' + pageId.replaceAll('-', ''),
      status: 'active',
      last_edited_time: now,
      synced_at: now,
      content_hash: 'hash' + n,
      raw_properties: {},
      ...fields,
    },
    blocks: texts.map((plain_text, i) => ({
      block_id: id(n * 1000 + i),
      page_id: pageId,
      parent_block_id: null,
      position: i,
      block_type: 'paragraph',
      plain_text,
      markdown_fragment: plain_text,
      rich_metadata: {},
      last_edited_time: now,
    })),
    media_assets: [],
  };
}
function media(block, fields = {}) {
  return {
    asset_id: block.block_id,
    block_id: block.block_id,
    page_id: block.page_id,
    modality: 'image',
    hosting_type: 'notion_hosted',
    original_url: 'https://files.example/photo?signature=one',
    url_expires_at: now,
    persistent_uri: null,
    sha256: null,
    transcript_or_ocr: null,
    processing_status: 'pending_mirror',
    ...fields,
  };
}

function openDisk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-sqlite-'));
  const path = join(dir, 'nested', 'kb.sqlite');
  const store = new SqliteStore(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON');
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db, path };
}

test('versioned WAL cache reopens across independent connections and rejects a newer schema', (t) => {
  const { store, db, path } = openDisk(t);
  db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=1');
  initialize(db);
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
  if (process.platform !== 'win32') {
    assert.equal(statSync(dirname(path)).mode & 0o077, 0);
    assert.equal(statSync(path).mode & 0o077, 0);
    assert.equal(statSync(path + '-wal').mode & 0o077, 0);
  }
  store.bind(id(90).toUpperCase().replaceAll('-', ''));
  const peer = new SqliteStore(path);
  try {
    assert.equal(peer.getState('data_source_id'), id(90));
    assert.throws(() => peer.bind(id(99)), /different Notion data source/);
  } finally {
    peer.close();
  }
  db.exec('PRAGMA user_version=123');
  assert.throws(() => new SqliteStore(path), /newer/);
  assert.equal(store.getState('data_source_id'), id(90));
});

test('foreign and unversioned populated SQLite files stay byte-identical and retain their journal mode', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-foreign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, pragmas] of [
    ['unversioned', ''],
    ['same-version', 'PRAGMA user_version=1'],
    ['other-app', 'PRAGMA user_version=1; PRAGMA application_id=42'],
  ]) {
    const path = join(dir, name + '.sqlite');
    const foreign = new DatabaseSync(path);
    foreign.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE original(value TEXT); INSERT INTO original VALUES('keep');" +
        pragmas,
    );
    foreign.close();
    const original = readFileSync(path);
    assert.throws(() => new SqliteStore(path), /not a V2 knowledge cache/);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(existsSync(path + '-wal'), false);
  }
});

test('single-page incremental refresh preserves unaffected FTS rows and cascades physical deletion', (t) => {
  const { store, db } = openDisk(t);
  const snapshot = page(1, ['root', 'nested', 'sibling']);
  snapshot.blocks[1].parent_block_id = snapshot.blocks[0].block_id;
  snapshot.blocks[1].position = 0;
  snapshot.blocks[2].position = 1;
  snapshot.blocks[1].block_type = 'image';
  snapshot.media_assets.push(media(snapshot.blocks[1]));
  const other = page(2, ['marker']);
  store.upsertPage(snapshot);
  store.upsertPage(other);
  const loaded = store.getPage(id(1));
  const binding = loaded.media_assets[0];
  assert.deepEqual(
    Object.fromEntries(Object.keys(snapshot.media_assets[0]).map((k) => [k, binding[k]])),
    snapshot.media_assets[0],
  );
  assert.deepEqual({ ...loaded, media_assets: [] }, { ...snapshot, media_assets: [] });
  assert.equal(binding.blob_sha256, null);
  assert.equal(binding.mirror_attempts, 0);
  db.exec(
    `CREATE TABLE touched(id TEXT); CREATE TRIGGER changed_chunk AFTER UPDATE ON search_chunks BEGIN INSERT INTO touched VALUES(new.page_id); END;`,
  );
  store.upsertPage(snapshot);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM touched').get().n, 0);
  snapshot.blocks[0].plain_text = 'revised';
  snapshot.blocks.splice(1, 1);
  snapshot.media_assets = [];
  store.upsertPage(snapshot);
  assert.deepEqual(
    db
      .prepare('SELECT id FROM touched')
      .all()
      .map((row) => row.id),
    [id(1)],
  );
  assert.deepEqual(store.stats(), {
    sources: 2,
    blocks: 3,
    fts_chunks: 5,
    media_assets: 0,
    pending_media: 0,
  });
  assert.deepEqual(store.search({ query: 'nested root' }), []);
  assert.equal(store.search({ query: 'marker' })[0].block_id, other.blocks[0].block_id);
  const withMedia = page(3, ['cascadeprobe']);
  withMedia.media_assets = [media(withMedia.blocks[0])];
  store.upsertPage(withMedia);
  db.prepare('DELETE FROM sources WHERE page_id=?').run(id(3));
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM media_assets WHERE page_id=?').get(id(3)).n,
    0,
  );
  assert.deepEqual(store.search({ query: 'cascadeprobe' }), []);
});

test('Chinese and English OR search rewards adjacent phrases and preserves exact page/block addressing', (t) => {
  const { store } = openDisk(t);
  const a = page(1, ['知识 图谱 index']);
  const b = page(2, ['知识 index 图谱']);
  const c = page(3, ['知识 数据']);
  for (const snapshot of [a, b, c]) store.upsertPage(snapshot);
  assert.deepEqual(tokenize('中文搜索 SQLite'), ['中文', '搜索', 'sqlite']);
  const hits = store.search({ query: '知识 图谱 index' });
  assert.equal(hits[0].block_id, a.blocks[0].block_id);
  assert.equal(
    hits[0].url,
    'https://www.notion.so/' +
      id(1).replaceAll('-', '') +
      '#' +
      a.blocks[0].block_id.replaceAll('-', ''),
  );
  assert.equal(hits.length, 3);
  assert.equal(store.search({ query: 'learning log' })[0].block_id, null);
  assert.deepEqual(store.search({ query: '*** "()+', limit: 3 }), []);
  assert.doesNotThrow(() => store.search({ query: 'OR NOT NEAR* col:"a' }));
});

test('asset processing survives a signed URL refresh, is indexed by transcript, and resets when the file changes', (t) => {
  const { store } = openDisk(t);
  const snapshot = page(1, ['会议图片'], {
    kind: 'media',
    scope: 'project',
    tags: ['tech', 'demo'],
  });
  snapshot.blocks[0].block_type = 'image';
  snapshot.media_assets = [
    media(snapshot.blocks[0], {
      persistent_uri: 's3://bucket/photo',
      sha256: 'abc',
      transcript_or_ocr: '蓝鲸 whale',
      processing_status: 'indexed',
    }),
  ];
  store.upsertPage(snapshot);
  snapshot.media_assets = [
    media(snapshot.blocks[0], { original_url: 'https://files.example/photo?signature=two' }),
  ];
  store.upsertPage(snapshot);
  assert.equal(store.getPage(id(1)).media_assets[0].persistent_uri, 's3://bucket/photo');
  const input = {
    query: 'whale',
    scope: 'project',
    kind: 'media',
    tags: ['tech', 'demo'],
    modality: 'image',
  };
  assert.equal(store.search(input)[0].block_id, snapshot.blocks[0].block_id);
  for (const field of [
    { scope: 'other' },
    { kind: 'note' },
    { tags: ['other'] },
    { modality: 'video' },
  ])
    assert.deepEqual(store.search({ ...input, ...field }), []);
  snapshot.media_assets[0].original_url = 'https://files.example/replacement?signature=three';
  store.upsertPage(snapshot);
  assert.equal(store.getPage(id(1)).media_assets[0].persistent_uri, null);
  assert.deepEqual(store.search(input), []);
  assert.equal(store.stats().pending_media, 1);
  assert.equal(store.finishSync(id(90), {}, new Set()), 1);
  assert.equal(store.finishSync(id(90), {}, new Set()), 0);
  assert.equal(store.getPage(id(1)).source.status, 'archived');
  assert.deepEqual(store.search({ query: '会议' }), []);
  assert.equal(store.stats().media_assets, 0);
});

test('page ingestion rolls back an incomplete block tree without disturbing previously indexed data', (t) => {
  const { store } = openDisk(t);
  const valid = page(1, ['before']);
  store.upsertPage(valid);
  const invalid = page(1, ['after']);
  invalid.media_assets = [media({ ...invalid.blocks[0], block_id: id(123) })];
  assert.throws(() => store.upsertPage(invalid), /media/);
  assert.equal(store.search({ query: 'before' })[0].page_id, id(1));
  assert.deepEqual(store.search({ query: 'after' }), []);
});

test('ledger records one durable claim and outcome, including ambiguous pending and failed operations', (t) => {
  const { store, path } = openDisk(t);
  const peer = new SqliteStore(path);
  try {
    const op = id(50);
    assert.equal(store.claimOperation(op, 'ha', 'create', null).fresh, true);
    assert.equal(peer.claimOperation(op, 'ha', 'create', null).operation.state, 'pending');
    assert.throws(() => peer.claimOperation(op, 'other', 'create', null), /different request/);
    store.settleOperation(op, 'completed', { id: id(1) }, id(1));
    const replay = peer.claimOperation(op, 'ha', 'create', null);
    assert.equal(replay.fresh, false);
    assert.equal(replay.operation.target_page_id, id(1));
    assert.deepEqual(JSON.parse(replay.operation.result_json), { id: id(1) });
    assert.throws(() => peer.settleOperation(op, 'failed', {}), /pending/);
    assert.throws(() => store.releaseUnsentOperation(op, 'ha'), /pending/);
    const unsent = id(52);
    store.claimOperation(unsent, 'hc', 'update', id(1));
    assert.throws(() => store.releaseUnsentOperation(unsent, 'wrong'), /original/);
    store.releaseUnsentOperation(unsent, 'hc');
    assert.equal(peer.claimOperation(unsent, 'hc', 'update', id(1)).fresh, true);
    const failed = id(51);
    store.claimOperation(failed, 'hb', 'archive', id(7));
    store.settleOperation(failed, 'failed', { error: 'stale' });
    assert.equal(peer.claimOperation(failed, 'hb', 'archive', id(7)).operation.state, 'failed');
  } finally {
    peer.close();
  }
});

test('tombstones and watermarks apply only to their inventory and restore FTS when a page reappears', (t) => {
  const { store, db } = openDisk(t);
  store.bind(id(90), [id(91)], { [id(91)]: 'notes' });
  const first = page(1, ['firsthit']);
  const second = page(2, ['secondhit'], { data_source_id: id(91) });
  store.upsertPage(first);
  store.upsertPage(second);
  const candidates = store.activeInventory(id(90));
  store.upsertPage(page(3, ['newarrival']));
  assert.equal(
    store.finishSync(
      id(90),
      {
        watermark_iso: now,
        watermark_page_ids: [id(3), id(1), id(3)],
        schema_hash: 'schema1',
        last_full_reconcile_at: now,
      },
      new Set(),
      candidates,
    ),
    1,
  );
  assert.equal(store.getPage(id(1)).source.status, 'archived');
  assert.equal(store.search({ query: 'firsthit' }).length, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM chunks_fts WHERE chunks_fts MATCH 'firsthit'").get().n,
    0,
  );
  assert.equal(store.search({ query: 'secondhit' }).length, 1);
  assert.equal(store.search({ query: 'newarrival' }).length, 1);
  const [primary, notes] = store.dataSources();
  assert.equal(primary.role, 'sources');
  assert.deepEqual(primary.watermark_page_ids, [id(1), id(3)]);
  assert.equal(notes.role, 'notes');
  assert.equal(notes.watermark_iso, null);
  store.finishSync(id(90), { watermark_iso: now, watermark_page_ids: [id(5)] });
  store.finishSync(id(90), {
    watermark_iso: '2026-01-01T00:00:00.000Z',
    watermark_page_ids: [id(7)],
  });
  assert.deepEqual(store.dataSources()[0].watermark_page_ids, [id(1), id(3), id(5)]);
  assert.equal(store.upsertPage(first), 0);
  assert.equal(store.search({ query: 'firsthit' })[0].page_id, id(1));

  store.bind(id(90));
  assert.equal(store.search({ query: 'secondhit' }).length, 0);
  assert.equal(store.stats().sources, 2);
  assert.equal(store.pageFingerprint(id(2)), null);
  assert.equal(store.getPage(id(2)), null);
  assert.throws(() => store.upsertPage(second), /unregistered/);
  store.bind(id(90), [id(91)]);
  assert.equal(store.getPage(id(2)).source.status, 'archived');
  assert.equal(store.dataSources()[1].watermark_iso, null);
  assert.deepEqual(store.search({ query: 'secondhit' }), []);
  store.upsertPage(second);
  assert.equal(store.search({ query: 'secondhit' }).length, 1);
});

test('matching content hashes preserve media enrichment across URL changes; changed hashes discard it', (t) => {
  const { store } = openDisk(t);
  const photo = page(1, ['diagram']);
  photo.media_assets = [
    media(photo.blocks[0], {
      sha256: 'same',
      transcript_or_ocr: 'heliograph',
      processing_status: 'indexed',
    }),
  ];
  store.upsertPage(photo);
  photo.media_assets = [
    media(photo.blocks[0], { sha256: 'same', original_url: 'https://new.example/path' }),
  ];
  store.upsertPage(photo);
  assert.equal(store.search({ query: 'heliograph' }).length, 1);
  photo.media_assets[0].sha256 = 'different';
  store.upsertPage(photo);
  assert.equal(store.search({ query: 'heliograph' }).length, 0);
});

test('a stale inventory cannot archive a page freshly committed by another connection', (t) => {
  const { store, path } = openDisk(t);
  store.bind(id(90), [id(91)]);
  const source = page(1, ['snapshot']);
  store.upsertPage(source);
  const baseline = store.activeInventory(id(90));
  const peer = new SqliteStore(path);
  try {
    source.source.synced_at = '2026-05-05T05:06:00.000Z';
    source.source.content_hash = 'revalidated';
    source.blocks[0].plain_text = 'revalidated';
    peer.upsertPage(source);
    assert.equal(store.finishSync(id(90), { last_full_reconcile_at: now }, new Set(), baseline), 0);
    assert.equal(store.search({ query: 'revalidated' }).length, 1);
    source.source.data_source_id = id(91);
    peer.upsertPage(source);
    assert.equal(store.markArchived(id(1), id(90)), 0);
    assert.equal(store.getPage(id(1)).source.data_source_id, id(91));
  } finally {
    peer.close();
  }
});

test('separate connections cannot broaden another reader or resurrect a page after a newer sync', (t) => {
  const { store, path } = openDisk(t);
  const peer = new SqliteStore(path);
  try {
    store.bind(id(90));
    peer.bind(id(90), [id(91)]);
    const secret = page(2, ['secondaryonly'], { data_source_id: id(91) });
    peer.upsertPage(secret);
    assert.deepEqual(store.search({ query: 'secondaryonly' }), []);
    assert.equal(store.isSourceActive(id(91)), false);
    assert.equal(store.pageFingerprint(id(2)), null);
    assert.equal(store.getPage(id(2)), null);
    assert.deepEqual(
      store.dataSources().map((row) => row.data_source_id),
      [id(90)],
    );
    assert.throws(() => store.upsertPage(secret), /unregistered/);
    const fresh = page(3, ['first ever']);
    assert.equal(store.pageRevision(id(3)), null);
    assert.equal(peer.commitSyncRead(id(3), null, null).applied, true);
    assert.equal(store.commitSyncRead(id(3), null, fresh).applied, false);
    assert.equal(store.commitSyncRead(id(3), store.pageRevision(id(3)), fresh).applied, true);
    assert.equal(store.getState('missing_page:' + id(3)), null);
    const snap = page(1, ['priorbody']);
    store.upsertPage(snap);
    const original = store.pageFingerprint(id(1)).revision;
    peer.markArchived(id(1));
    assert.deepEqual(store.commitSyncRead(id(1), original, snap), {
      applied: false,
      edges: 0,
      archived: 0,
    });
    assert.equal(store.search({ query: 'priorbody' }).length, 0);
    const archived = store.pageFingerprint(id(1)).revision;
    assert.equal(store.commitSyncRead(id(1), archived, snap).applied, true);
    assert.equal(store.commitSyncRead(id(1), original, null).applied, false);
    assert.equal(store.search({ query: 'priorbody' }).length, 1);
  } finally {
    peer.close();
  }
});

test('moving a paragraph across scopes removes its text and anchor from the old page overview', (t) => {
  const { store, db } = openDisk(t);
  const original = page(1, ['meeting password placeholder', 'still visible']);
  const moved = original.blocks[0];
  const next = page(2, [], { scope: 'private' });
  next.blocks.push({ ...moved, page_id: id(2) });
  const read = db.prepare('SELECT l1_overview FROM sources WHERE page_id=?');
  store.upsertPage(original);
  assert.match(read.get(id(1)).l1_overview, /meeting password placeholder/);
  store.upsertPage(next);
  const oldOverview = read.get(id(1)).l1_overview;
  assert.match(oldOverview, /still visible/);
  assert.ok(!oldOverview.includes(moved.block_id) && !oldOverview.includes(moved.plain_text));
  const newOverview = read.get(id(2)).l1_overview;
  assert.ok(newOverview.includes(moved.block_id) && newOverview.includes(moved.plain_text));
});

test('a moved media block retains matching enrichment and invalidates reads of the old owner', (t) => {
  const { store } = openDisk(t);
  const original = page(1, ['asset']);
  original.media_assets = [
    media(original.blocks[0], {
      persistent_uri: 's3://bucket/photo',
      transcript_or_ocr: 'movingneedle',
      processing_status: 'indexed',
    }),
  ];
  store.upsertPage(original);
  const oldRevision = store.pageRevision(id(1));
  const dest = page(2, []);
  dest.blocks = [{ ...original.blocks[0], page_id: id(2) }];
  dest.media_assets = [media(dest.blocks[0])];
  store.upsertPage(dest);
  assert.equal(store.getPage(id(2)).media_assets[0].persistent_uri, 's3://bucket/photo');
  assert.equal(store.search({ query: 'movingneedle' })[0].page_id, id(2));
  assert.equal(store.commitSyncRead(id(1), oldRevision, original).applied, false);
});

test('schema 3 migration preserves old enrichment and noncanonical asset handles, and enqueues real block IDs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-media-'));
  const file = join(dir, 'cache.sqlite');
  let store = new SqliteStore(file);
  const db = new DatabaseSync(file);
  t.after(() => {
    store?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = page(31, ['one', 'two']);
  const [one, two] = snapshot.blocks;
  snapshot.media_assets = [media(one), media(two)];
  store.upsertPage(snapshot);
  store.close();
  store = undefined;
  restoreV3MediaSchema(db);
  db.prepare(
    "UPDATE media_assets SET asset_id=?,persistent_uri='file:///old',sha256=?,transcript_or_ocr='legacy OCR',processing_status='indexed' WHERE block_id=?",
  ).run('legacy-figure', '9'.repeat(64), one.block_id);
  db.prepare('UPDATE media_assets SET asset_id=? WHERE block_id=?').run(id(672), two.block_id);
  db.exec('PRAGMA user_version=3');
  store = new SqliteStore(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
  assert.equal(store.assets.metrics().totalBlobs, 0);
  assert.equal(store.assets.get('legacy-figure').transcript_or_ocr, 'legacy OCR');
  assert.equal(store.assets.get('legacy-figure').blob_sha256, null);
  assert.equal(store.assets.getByBlock(one.block_id).sha256, '9'.repeat(64));
  assert.equal(store.assets.getByBlock(one.block_id).persistent_uri, 'file:///old');
  assert.ok(
    db
      .prepare(
        "SELECT 1 FROM sync_jobs WHERE target_id=? AND job_type='mirror_asset' AND status='queued'",
      )
      .get(two.block_id),
  );
  store.upsertPage(snapshot);
  assert.equal(store.assets.getByBlock(one.block_id).asset_id, 'legacy-figure');
  assert.equal(store.assets.get(id(672)).block_id, two.block_id);
  assert.equal(store.search({ query: 'legacy OCR' })[0].block_id, one.block_id);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('an interrupted mirror cannot bind across archive and restoration, and a local-only handle follows source scope', (t) => {
  const { store, path } = openDisk(t);
  store.bind(id(90), [id(91)]);
  const snapshot = page(4, ['asset'], { data_source_id: id(91) });
  const b = snapshot.blocks[0];
  snapshot.media_assets = [media(b)];
  store.upsertPage(snapshot);
  const observed = store.assets.getByBlock(b.block_id);
  assert.equal(store.assets.beginAttempt(observed), true);
  const blob = store.assets.putBlob({
    sha256: 'e'.repeat(64),
    byte_size: 72,
    mime_type: 'image/png',
    storage_backend: 'local_fs',
    storage_key: 'cas/e',
    public_or_cdn_url: null,
  });
  const local = {
    asset_id: id(787),
    page_id: snapshot.source.page_id,
    modality: 'image',
    blob,
    filename: 'a.png',
    caption: 'local',
    persistent_uri: 'file:///cas/e',
  };
  assert.throws(
    () =>
      store.assets.saveLocal(local, () => {
        throw Error('receipt failure');
      }),
    /receipt/,
  );
  assert.equal(store.assets.getLocal(local.asset_id), null);
  assert.equal(store.assets.saveLocal(local).block_id, null);
  store.markArchived(snapshot.source.page_id);
  assert.equal(store.assets.getLocal(local.asset_id), null);
  store.upsertPage(snapshot);
  assert.equal(store.assets.bindBlob(observed, blob, local.persistent_uri), false);
  assert.equal(store.jobs.counts().queued, 1);
  assert.equal(store.assets.getLocal(local.asset_id).blob_sha256, blob.sha256);
  const restricted = new SqliteStore(path);
  try {
    restricted.bind(id(90));
    assert.equal(restricted.assets.getLocal(local.asset_id), null);
    assert.equal(restricted.assets.get(b.block_id), null);
  } finally {
    restricted.close();
  }
});

test('v4 migration preserves verified bytes and old OCR and queues only active supported bindings', (t) => {
  const { store, db, path } = openDisk(t);
  const sha = 'c'.repeat(64);
  const blob = store.assets.putBlob({
    sha256: sha,
    byte_size: 51,
    mime_type: 'image/png',
    storage_backend: 'local_fs',
    storage_key: 'cas/c',
    public_or_cdn_url: null,
  });
  const snapshot = page(44, ['caption', 'generic', 'pending']);
  const refs = snapshot.blocks.map((b, i) =>
    media(b, {
      ...(i === 1 ? { modality: 'file' } : {}),
      transcript_or_ocr: 'previous recognition',
    }),
  );
  snapshot.media_assets = refs;
  store.upsertPage(snapshot);
  for (const ref of refs.slice(0, 2))
    store.assets.bindBlob(store.assets.getByBlock(ref.block_id), blob, 'file:///vault/item');
  const legacy = store.claimOperation(id(60), 'hash', 'update', snapshot.source.page_id);
  assert.equal(legacy.fresh, true);
  store.settleOperation(id(60), 'completed', { previousReceipt: true });
  restoreV4PerceptionSchema(db);
  db.exec(
    "UPDATE media_assets SET processing_status=CASE WHEN modality='file' THEN 'pending_ai' ELSE 'mirrored' END WHERE blob_sha256 IS NOT NULL; PRAGMA user_version=4",
  );
  const rows = () => db.prepare('SELECT rowid FROM search_chunks ORDER BY rowid').all();
  const oldRows = rows();
  const second = new SqliteStore(path);
  try {
    assert.deepEqual(rows(), oldRows);
    assert.equal(second.assets.getByBlock(refs[0].block_id).processing_status, 'pending_ai');
    assert.equal(
      second.assets.getByBlock(refs[0].block_id).transcript_or_ocr,
      'previous recognition',
    );
    assert.equal(second.assets.getByBlock(refs[1].block_id).processing_status, 'mirrored');
    assert.equal(second.assets.getByBlock(refs[2].block_id).processing_status, 'pending_mirror');
    assert.deepEqual(
      db
        .prepare("SELECT target_id FROM sync_jobs WHERE job_type='analyze_asset'")
        .all()
        .map((r) => r.target_id),
      [refs[0].block_id],
    );
    assert.equal(second.assets.getBlob(sha).storage_key, 'cas/c');
    assert.equal(second.perception.get(sha), null);
    assert.equal(second.perception.dispatchId(sha), null);
    assert.equal(
      second.claimOperation(id(60), 'hash', 'update', snapshot.source.page_id).operation.state,
      'completed',
    );
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    second.close();
  }
});

test('perception retains dispatch uncertainty and binds only the current digest and active page generation', (t) => {
  const { store, db, path } = openDisk(t),
    other = new SqliteStore(path);
  try {
    const sha = 'b'.repeat(64);
    const snapshot = page(46, ['architecture']);
    snapshot.media_assets = [media(snapshot.blocks[0])];
    store.upsertPage(snapshot);
    const blob = store.assets.putBlob({
      sha256: sha,
      byte_size: 51,
      mime_type: 'image/png',
      storage_backend: 'local_fs',
      storage_key: 'cas/b',
      public_or_cdn_url: null,
    });
    const ref = () => store.assets.getByBlock(snapshot.blocks[0].block_id);
    store.assets.bindBlob(ref(), blob, 'file:///vault/object');
    const job = ref();
    const result = {
      modality: 'image',
      provider_model: 'offline',
      summary: 'a topology',
      full_text: 'cacheneedle',
      structured_segments: [],
      extracted_tags: ['graph'],
    };
    assert.equal(store.perception.claim(sha, 'abandoned', Date.now()), true);
    assert.equal(store.perception.beginDispatch(sha, 'abandoned', null), true);
    assert.equal(other.perception.recoverableDispatchId(sha), null);
    db.prepare('UPDATE blob_ai_leases SET expires_at=0').run();
    assert.equal(other.perception.recoverableDispatchId(sha), 'abandoned');
    assert.equal(other.perception.claim(sha, 'replacement', Date.now()), true);
    assert.equal(other.perception.beginDispatch(sha, 'replacement', null), false);
    assert.equal(store.perception.commit(job, 'abandoned', result), null);
    assert.equal(other.perception.beginDispatch(sha, 'replacement', 'abandoned'), true);
    db.exec(`CREATE TRIGGER reject_extraction_chunk BEFORE INSERT ON content_chunks
        WHEN NEW.chunk_kind='image_vlm' BEGIN SELECT RAISE(ABORT,'chunk unavailable'); END`);
    assert.throws(() => other.perception.commit(job, 'replacement', result), /chunk unavailable/);
    assert.equal(store.perception.get(sha), null);
    assert.equal(store.perception.dispatchId(sha), 'replacement');
    assert.equal(ref().processing_status, 'pending_ai');
    db.exec('DROP TRIGGER reject_extraction_chunk');
    assert.equal(other.perception.commit(job, 'replacement', result), 1);
    assert.equal(store.perception.dispatchId(sha), null);
    assert.equal(store.perception.get(sha).revision, 1);
    assert.equal(store.search({ query: 'cacheneedle' })[0].block_id, snapshot.blocks[0].block_id);
    other.perception.release(sha, 'replacement');
    store.markArchived(snapshot.source.page_id);
    assert.equal(store.perception.applyCached(job), null);
    assert.equal(store.search({ query: 'cacheneedle' }).length, 0);
    store.upsertPage(snapshot);
    assert.equal(store.assets.getByBlock(job.block_id).processing_status, 'indexed');
    assert.equal(store.search({ query: 'cacheneedle' })[0].block_id, job.block_id);
    const replacement = structuredClone(snapshot);
    replacement.media_assets[0].original_url = 'https://files.example/new.png';
    store.upsertPage(replacement);
    assert.equal(store.search({ query: 'cacheneedle' }).length, 0);
    assert.equal(store.assets.getByBlock(job.block_id).processing_status, 'pending_mirror');
  } finally {
    other.close();
  }
});

test('a forced extraction updates visible siblings and removes obsolete hits before a broader reader refreshes', (t) => {
  const { store: narrow, db, path } = openDisk(t);
  const sha = 'a'.repeat(64);
  narrow.bind(id(90));
  const broad = new SqliteStore(path);
  try {
    broad.bind(id(90), [id(91)]);
    const source = page(50, ['figure']),
      secondary = page(51, ['figure'], { data_source_id: id(91) });
    const blob = broad.assets.putBlob({
      sha256: sha,
      byte_size: 52,
      mime_type: 'image/png',
      storage_backend: 'local_fs',
      storage_key: 'cas/a',
      public_or_cdn_url: null,
    });
    for (const snapshot of [source, secondary]) {
      snapshot.media_assets = [media(snapshot.blocks[0])];
      broad.upsertPage(snapshot);
      broad.assets.bindBlob(
        broad.assets.getByBlock(snapshot.blocks[0].block_id),
        blob,
        'file:///vault/object',
      );
    }
    const first = source.blocks[0].block_id,
      second = secondary.blocks[0].block_id;
    const result = (text) => ({
      modality: 'image',
      provider_model: 'fixture-vlm',
      summary: text,
      full_text: text,
      structured_segments: [],
      extracted_tags: [],
    });
    for (const [connection, token, word] of [
      [broad, 'first', 'oldvisual'],
      [narrow, 'forced', 'newvisual'],
    ]) {
      assert.equal(connection.perception.claim(sha, token, Date.now()), true);
      assert.equal(connection.perception.beginDispatch(sha, token, null), true);
      connection.perception.commit(connection.assets.getByBlock(first), token, result(word));
      connection.perception.release(sha, token);
      if (connection === broad) {
        broad.perception.applyCached(broad.assets.getByBlock(second));
        assert.equal(broad.search({ query: 'oldvisual' }).length, 2);
      }
    }
    assert.equal(narrow.assets.getByBlock(second), null);
    assert.equal(broad.search({ query: 'oldvisual' }).length, 0);
    assert.equal(broad.search({ query: 'newvisual' }).length, 1);
    broad.bind(id(90), [id(91)]);
    assert.equal(broad.search({ query: 'newvisual' }).length, 2);
    narrow.bind(id(90));
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM sync_jobs WHERE job_type='analyze_asset' AND status='queued' AND target_id=?",
        )
        .get(second).n,
      0,
    );
    assert.equal(broad.search({ query: 'newvisual' }).length, 1);
  } finally {
    broad.close();
  }
});
