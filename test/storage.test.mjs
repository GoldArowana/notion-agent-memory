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
    processing_status: 'pending',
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
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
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
  assert.deepEqual(store.getPage(id(1)), snapshot);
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
  assert.deepEqual(store.stats(), { sources: 2, blocks: 3, media_assets: 0, pending_media: 0 });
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
  assert.equal(store.archiveMissing(new Set()), 1);
  assert.equal(store.archiveMissing(new Set()), 0);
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
