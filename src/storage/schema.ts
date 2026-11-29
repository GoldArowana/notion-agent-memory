import type { DatabaseSync } from 'node:sqlite';
import { headingPaths, type IndexBlock } from '../notion/block-index.js';

import { propertiesHash } from '../notion/block-mapper.js';
import { graphSchema, backfillKnowledgeEdges } from './knowledge-graph.js';
import { transaction } from './transaction.js';
import { migratePerception } from './perception-schema.js';
import { migrateRetrieval } from './retrieval.js';
import { vectorSchema, migrateVectorCacheVersion } from '../search/vector-store.js';
import { migrateMemory } from './memory-store.js';
import { memoryOperationSchema } from './memory-operations.js';
import { consolidationSchema } from './memory-consolidation-store.js';
import { migrateTrust } from '../security/memory-trust.js';
import { migrateDisclosure } from './disclosure-store.js';
import { prospectiveSchema } from './prospective-store.js';
import { migrateAssets } from './asset-schema.js';
import { SYNC_JOBS_SCHEMA_V3, migrateMirrorJobs, migrateEmbeddingJobs } from './sync-jobs.js';

const migrations: (string | ((db: DatabaseSync) => void))[] = [
  `
  CREATE TABLE sources (
    page_id TEXT PRIMARY KEY, data_source_id TEXT NOT NULL, title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('note','fact','inference','resource','media')),
    scope TEXT NOT NULL, tags_json TEXT NOT NULL, source_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','archived')),
    last_edited_time TEXT NOT NULL, content_hash TEXT NOT NULL, synced_at TEXT NOT NULL,
    raw_properties_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE blocks (
    block_id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
    parent_block_id TEXT, position INTEGER NOT NULL CHECK(position >= 0), block_type TEXT NOT NULL,
    plain_text TEXT NOT NULL, markdown_fragment TEXT NOT NULL, rich_metadata_json TEXT NOT NULL,
    last_edited_time TEXT NOT NULL, UNIQUE(block_id,page_id)
  ) STRICT;
  CREATE INDEX blocks_by_page ON blocks(page_id,parent_block_id,position);
  CREATE TABLE media_assets (
    asset_id TEXT PRIMARY KEY, block_id TEXT NOT NULL, page_id TEXT NOT NULL,
    modality TEXT NOT NULL CHECK (modality IN ('image','audio','video','pdf','file')),
    hosting_type TEXT NOT NULL CHECK (hosting_type IN ('notion_hosted','external')),
    original_url TEXT NOT NULL, url_expires_at TEXT, persistent_uri TEXT, sha256 TEXT,
    transcript_or_ocr TEXT,
    processing_status TEXT NOT NULL CHECK (processing_status IN ('pending','mirrored','indexed','failed')),
    FOREIGN KEY(block_id,page_id) REFERENCES blocks(block_id,page_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX media_by_block ON media_assets(block_id,page_id);
  CREATE INDEX media_by_page ON media_assets(page_id,modality);
  CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE write_operations (
    operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('create','update','archive')), target_page_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('pending','completed','failed')),
    result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;

  -- Stable rowids let FTS remove a single changed/deleted chunk without scanning its virtual table.
  CREATE TABLE search_chunks (
    rowid INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
    block_id TEXT UNIQUE REFERENCES blocks(block_id) ON DELETE CASCADE,
    title TEXT NOT NULL, tags TEXT NOT NULL, content TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX page_title_chunk ON search_chunks(page_id) WHERE block_id IS NULL;
  CREATE INDEX chunks_by_page ON search_chunks(page_id);
  CREATE VIRTUAL TABLE chunks_fts USING fts5(
    page_id UNINDEXED, block_id UNINDEXED, title, tags, content,
    content='search_chunks', content_rowid='rowid', tokenize='unicode61'
  );
  CREATE TRIGGER chunk_index_insert AFTER INSERT ON search_chunks BEGIN
    INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content);
  END;
  CREATE TRIGGER chunk_index_delete AFTER DELETE ON search_chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content);
  END;
  CREATE TRIGGER chunk_index_update AFTER UPDATE ON search_chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content);
    INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content);
  END;
  `,
  (db) => {
    // v1 stored the raw Notion payload directly. Nest it before adding derived fields
    // so a future Notion block can freely use "heading_path" or "native" itself.
    const rows = db.prepare(
      'SELECT block_id,parent_block_id,position,block_type,plain_text FROM blocks WHERE page_id=?',
    );
    const update = db.prepare(`UPDATE blocks SET rich_metadata_json =
      json_object('native',json(rich_metadata_json),'heading_path',json(?)) WHERE block_id=?`);
    for (const page of db.prepare('SELECT page_id FROM sources').iterate()) {
      const blocks = rows.all(page.page_id!) as unknown as IndexBlock[];
      for (const [id, path] of headingPaths(blocks)) update.run(JSON.stringify(path), id);
    }
  },
  (db) => {
    db.exec(`
      CREATE TABLE data_sources (
        data_source_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('sources','notes','entities','general')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        watermark_iso TEXT, watermark_page_ids_json TEXT NOT NULL DEFAULT '[]',
        last_full_reconcile_at TEXT, schema_hash TEXT
      ) STRICT;
      CREATE INDEX sources_by_inventory ON sources(data_source_id,status,page_id);
      ALTER TABLE sources ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE sources ADD COLUMN properties_hash TEXT NOT NULL DEFAULT '';
      INSERT INTO data_sources(data_source_id,role,watermark_iso)
        SELECT value,'sources',(SELECT value FROM sync_state WHERE key='last_synced_edited_time')
        FROM sync_state WHERE key='data_source_id';
      INSERT OR IGNORE INTO data_sources(data_source_id,role) SELECT DISTINCT data_source_id,'general' FROM sources;
      UPDATE data_sources SET watermark_page_ids_json=(
        SELECT json_group_array(page_id ORDER BY page_id) FROM sources
        WHERE sources.data_source_id=data_sources.data_source_id AND last_edited_time=watermark_iso
      );
      DELETE FROM search_chunks WHERE page_id IN (SELECT page_id FROM sources WHERE status='archived');
    `);
    const update = db.prepare('UPDATE sources SET properties_hash=? WHERE page_id=?');
    for (const row of db.prepare('SELECT page_id,raw_properties_json FROM sources').iterate()) {
      update.run(propertiesHash(JSON.parse(String(row.raw_properties_json))), row.page_id!);
    }
    db.exec(graphSchema);
    backfillKnowledgeEdges(db);
    db.exec(SYNC_JOBS_SCHEMA_V3);
  },
  (db) => {
    migrateMirrorJobs(db);
    migrateAssets(db);
  },
  migratePerception,
  (db) => {
    db.exec(`ALTER TABLE write_operations ADD COLUMN repair_source_id TEXT;
      CREATE INDEX pending_write_repairs ON write_operations(repair_source_id) WHERE repair_source_id IS NOT NULL;
      UPDATE write_operations SET repair_source_id=(SELECT value FROM sync_state WHERE key='data_source_id')
      WHERE action='create' AND state='completed' AND target_page_id IS NOT NULL
      AND json_extract(result_json,'$.cache_refreshed')=0
      AND NOT EXISTS (SELECT 1 FROM sources WHERE page_id=write_operations.target_page_id);`);
    db.exec(vectorSchema);
    migrateRetrieval(db);
    migrateEmbeddingJobs(db);
  },
  (db) => {
    migrateMemory(db);
    db.exec(memoryOperationSchema);
    db.exec(consolidationSchema);
    migrateVectorCacheVersion(db);
  },
  (db) => {
    migrateTrust(db);
    migrateDisclosure(db);
    db.exec(prospectiveSchema);
  },
];

// The SQLite file header carries our ASCII "KBV2" application ID.
const applicationId = 0x4b425632;

function cacheVersion(db: DatabaseSync): number {
  const row = db
    .prepare(
      `SELECT application_id, user_version,
    EXISTS (SELECT 1 FROM sqlite_schema) AS populated
    FROM pragma_application_id, pragma_user_version`,
    )
    .get()!;
  const version = Number(row.user_version);
  if (row.application_id === 0 && version === 0 && row.populated === 0) return 0;
  if (row.application_id !== applicationId || version < 1) {
    throw new Error('This file is not a V2 knowledge cache. Choose a new KB_CACHE_PATH.');
  }
  if (version > migrations.length)
    throw new Error('This cache needs a newer version of the knowledge service.');
  return version;
}

export function initialize(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout=5000');
  // Changing journal_mode affects the database file. Verify ownership first.
  cacheVersion(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON');
  transaction(db, () => {
    const version = cacheVersion(db);
    if (version === 0) db.exec('PRAGMA application_id=' + applicationId);
    for (let i = version; i < migrations.length; i++) {
      const migrate = migrations[i]!;
      if (typeof migrate === 'string') db.exec(migrate);
      else migrate(db);
      db.exec('PRAGMA user_version=' + (i + 1));
    }
  });
}
