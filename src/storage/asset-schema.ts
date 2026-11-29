import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function migrateAssets(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE asset_blobs (
      sha256 TEXT PRIMARY KEY CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      byte_size INTEGER NOT NULL CHECK(byte_size>=0), mime_type TEXT NOT NULL,
      storage_backend TEXT NOT NULL CHECK(storage_backend IN ('local_fs','s3_r2')),
      storage_key TEXT NOT NULL, public_or_cdn_url TEXT,
      created_at TEXT NOT NULL, verified_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE asset_publish_leases (
      sha256 TEXT PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    ALTER TABLE media_assets RENAME TO media_v3;
    DROP INDEX media_by_block;
    DROP INDEX media_by_page;
    CREATE TABLE media_assets (
      asset_id TEXT PRIMARY KEY, block_id TEXT NOT NULL UNIQUE REFERENCES blocks(block_id) ON DELETE CASCADE,
      page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
      modality TEXT NOT NULL CHECK(modality IN ('image','audio','video','pdf','file')),
      hosting_type TEXT NOT NULL CHECK(hosting_type IN ('notion_hosted','external')),
      filename TEXT, mime_type TEXT, byte_size INTEGER CHECK(byte_size>=0),
      original_url TEXT NOT NULL, url_expires_at TEXT, blob_sha256 TEXT REFERENCES asset_blobs(sha256),
      persistent_uri TEXT, sha256 TEXT, transcript_or_ocr TEXT,
      processing_status TEXT NOT NULL CHECK(processing_status IN ('pending_mirror','mirrored','pending_ai','indexed','failed')),
      mirror_attempts INTEGER NOT NULL DEFAULT 0 CHECK(mirror_attempts>=0), last_error TEXT,
      ai_metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(ai_metadata_json)),
      updated_at TEXT NOT NULL, binding_version TEXT NOT NULL, mirror_eligible INTEGER NOT NULL CHECK(mirror_eligible IN(0,1)),
      FOREIGN KEY(block_id,page_id) REFERENCES blocks(block_id,page_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX media_by_page ON media_assets(page_id,modality);
    CREATE INDEX media_by_blob ON media_assets(blob_sha256) WHERE blob_sha256 IS NOT NULL;
    CREATE TABLE local_asset_ingests (
      asset_id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
      modality TEXT NOT NULL CHECK(modality IN ('image','audio','video','pdf','file')),
      blob_sha256 TEXT NOT NULL REFERENCES asset_blobs(sha256), filename TEXT, caption TEXT NOT NULL,
      persistent_uri TEXT NOT NULL, created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX local_ingests_page ON local_asset_ingests(page_id);
    INSERT INTO media_assets(asset_id,block_id,page_id,modality,hosting_type,original_url,url_expires_at,
      persistent_uri,sha256,transcript_or_ocr,processing_status,updated_at,binding_version,mirror_eligible)
    SELECT asset_id,block_id,page_id,modality,hosting_type,original_url,url_expires_at,persistent_uri,sha256,
      transcript_or_ocr,CASE WHEN processing_status='pending' THEN 'pending_mirror' ELSE processing_status END,
      strftime('%Y-%m-%dT%H:%M:%fZ','now'),lower(hex(randomblob(16))),1
    FROM (SELECT m.*,row_number() OVER(PARTITION BY block_id ORDER BY (asset_id=block_id) DESC,
      (processing_status='indexed') DESC,(persistent_uri IS NOT NULL) DESC,asset_id) AS choice FROM media_v3 m) WHERE choice=1;
  `);
  // Old programmatic imports could bind multiple assets to one block. Keep every
  // unselected original row for audit while adopting the native one-file-per-block contract.
  if (
    db
      .prepare(
        'SELECT 1 FROM media_v3 WHERE asset_id NOT IN (SELECT asset_id FROM media_assets) LIMIT 1',
      )
      .get()
  ) {
    db.exec(
      'CREATE TABLE media_v3_extra_bindings AS SELECT * FROM media_v3 WHERE asset_id NOT IN (SELECT asset_id FROM media_assets)',
    );
  }
  db.exec('DROP TABLE media_v3');
  // A v3 hash/URI may come from a different vault. A CAS row requires verified content.
  const enqueue =
    db.prepare(`INSERT INTO sync_jobs(job_id,job_type,target_id,priority,status,next_run_at,payload_json,created_at,updated_at)
    VALUES(?,'mirror_asset',?,0,'queued',?,'{}',?,?)`);
  const time = new Date().toISOString();
  for (const row of db
    .prepare(
      `SELECT block_id FROM media_assets JOIN sources USING(page_id)
    JOIN data_sources USING(data_source_id) WHERE enabled=1 AND status='active' AND processing_status='pending_mirror'`,
    )
    .iterate()) {
    enqueue.run(randomUUID(), row.block_id!, time, time, time);
  }
}
