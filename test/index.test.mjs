import { restoreV3MediaSchema } from './asset-migration-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { headingPaths } from '../dist/notion/block-index.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const id = (n) => 'bb000000-0000-4000-8000-' + String(n).padStart(12, '0');

function page() {
  const source = {
    page_id: id(1),
    data_source_id: id(50),
    title: 'Notebook',
    kind: 'note',
    scope: '',
    tags: [],
    source_url: '',
    status: 'active',
    last_edited_time: '2026-01-01T00:00:00.000Z',
    content_hash: 'existing-notion-hash',
    synced_at: '2026-01-02T00:00:00.000Z',
    raw_properties: {},
  };
  function block(n, parent, position, block_type, plain_text) {
    return {
      block_id: id(n),
      page_id: source.page_id,
      parent_block_id: parent ? id(parent) : null,
      position,
      block_type,
      plain_text,
      markdown_fragment: plain_text,
      last_edited_time: source.last_edited_time,
      rich_metadata: { native: 'future native field', heading_path: 'belongs to Notion' },
    };
  }
  return {
    source,
    media_assets: [],
    blocks: [
      block(2, null, 0, 'heading_1', 'Architecture'),
      block(3, null, 1, 'heading_2', 'Storage'),
      block(4, null, 2, 'column_list', ''),
      block(5, 4, 0, 'heading_3', 'WAL'),
      block(6, 4, 1, 'paragraph', 'deepsearch'),
      block(7, null, 3, 'paragraph', 'outersearch'),
      block(8, null, 4, 'heading_1', 'Other'),
      block(9, null, 5, 'paragraph', 'newchapter'),
    ],
  };
}

test('heading context follows sibling positions and stays inside nested readonly containers', () => {
  const snapshot = page();
  const paths = headingPaths([...snapshot.blocks].reverse());
  assert.deepEqual(paths.get(id(6)), ['Architecture', 'Storage', 'WAL']);
  assert.deepEqual(paths.get(id(7)), ['Architecture', 'Storage']);
  assert.deepEqual(paths.get(id(9)), ['Other']);
  const [malformed] = snapshot.blocks;
  assert.throws(
    () => headingPaths([{ ...malformed, parent_block_id: malformed.block_id }]),
    /cyclic/,
  );
  assert.throws(() => headingPaths([malformed, malformed]), /duplicate/i);
});

test('v1 cache gains searchable breadcrumbs in place without changing native metadata, receipts, or FTS rowids', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-path-migration-'));
  const file = join(dir, 'cache.sqlite');
  let store;
  let db;
  t.after(() => {
    db?.close();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = page();
  store = new SqliteStore(file);
  store.upsertPage(snapshot);
  store.setState('last_synced_edited_time', snapshot.source.last_edited_time);
  const operation = id(901);
  store.claimOperation(operation, 'immutable', 'update', id(1));
  store.settleOperation(operation, 'completed', { receipt: true });
  store.close();

  store = undefined;
  db = new DatabaseSync(file);
  restoreV3MediaSchema(db);
  // Reconstruct the v1 storage format, including native keys named like index fields.
  db.exec(
    `DROP TABLE sync_webhook_events; DROP TABLE sync_jobs; DROP TABLE knowledge_edges; DROP TABLE data_sources;
     DROP INDEX sources_by_inventory; ALTER TABLE sources DROP COLUMN properties_hash; ALTER TABLE sources DROP COLUMN sync_revision;
     UPDATE blocks SET rich_metadata_json=json_extract(rich_metadata_json,'$.native'); PRAGMA user_version=1;`,
  );
  const rowids = () => db.prepare('SELECT rowid FROM search_chunks ORDER BY rowid').all();
  const original = rowids();
  store = new SqliteStore(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  assert.deepEqual(store.dataSources()[0].watermark_page_ids, [id(1)]);
  assert.equal(store.dataSources()[0].watermark_iso, snapshot.source.last_edited_time);
  assert.deepEqual(rowids(), original);
  assert.deepEqual(store.getPage(id(1)), snapshot);
  const metadata = () =>
    JSON.parse(
      db.prepare('SELECT rich_metadata_json FROM blocks WHERE block_id=?').get(id(6))
        .rich_metadata_json,
    );
  assert.deepEqual(metadata(), {
    native: snapshot.blocks[4].rich_metadata,
    heading_path: ['Architecture', 'Storage', 'WAL'],
  });
  assert.deepEqual(store.search({ query: 'deepsearch' })[0].heading_path, [
    'Architecture',
    'Storage',
    'WAL',
  ]);
  assert.deepEqual(store.search({ query: 'Notebook' })[0].heading_path, []);
  assert.equal(
    store.claimOperation(operation, 'immutable', 'update', id(1)).operation.state,
    'completed',
  );

  snapshot.blocks[1].plain_text = 'Persistence';
  store.upsertPage(snapshot);
  assert.deepEqual(store.search({ query: 'deepsearch' })[0].heading_path, [
    'Architecture',
    'Persistence',
    'WAL',
  ]);
  assert.deepEqual(store.search({ query: 'outersearch' })[0].heading_path, [
    'Architecture',
    'Persistence',
  ]);
  assert.deepEqual(rowids(), original);
  const broken = structuredClone(snapshot);
  broken.blocks[1].plain_text = 'incorrect';
  broken.media_assets.push({ block_id: id(99), page_id: id(1) });
  assert.throws(() => store.upsertPage(broken), /media/i);
  assert.deepEqual(metadata().heading_path, ['Architecture', 'Persistence', 'WAL']);
  assert.deepEqual(store.search({ query: 'incorrect' }), []);
});
