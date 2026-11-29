import { migrateMirrorJobs } from '../dist/storage/sync-jobs.js';
import { restoreV4SearchSchema } from './content-chunk-migration-fixture.mjs';
import { restoreV5Schema } from './vector-migration-fixture.mjs';

export function restoreV4PerceptionSchema(db) {
  restoreV5Schema(db);
  restoreV4SearchSchema(db);
  db.exec(`DROP TRIGGER retire_deleted_analysis;
    DROP TABLE companion_appends; DROP TABLE companion_leases;
    DROP TABLE blob_ai_extractions; DROP TABLE blob_ai_leases; DROP TABLE blob_ai_dispatches;
    ALTER TABLE media_assets DROP COLUMN ai_revision;
    DELETE FROM sync_jobs WHERE job_type='analyze_asset';`);
  migrateMirrorJobs(db);
}

// Recreate the v3 media layout while retaining old native IDs, media enrichment, and receipts.
export function restoreV3MediaSchema(db) {
  restoreV4PerceptionSchema(db);
  db.exec(`
    CREATE TABLE old_media (
      asset_id TEXT PRIMARY KEY, block_id TEXT NOT NULL, page_id TEXT NOT NULL,
      modality TEXT NOT NULL, hosting_type TEXT NOT NULL, original_url TEXT NOT NULL,
      url_expires_at TEXT, persistent_uri TEXT, sha256 TEXT, transcript_or_ocr TEXT,
      processing_status TEXT NOT NULL CHECK(processing_status IN('pending','mirrored','indexed','failed')),
      FOREIGN KEY(block_id,page_id) REFERENCES blocks(block_id,page_id) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO old_media SELECT asset_id,block_id,page_id,modality,hosting_type,original_url,url_expires_at,
      persistent_uri,sha256,transcript_or_ocr,CASE WHEN processing_status='pending_mirror' THEN 'pending' ELSE processing_status END
      FROM media_assets;
    DROP TABLE media_assets;
    ALTER TABLE old_media RENAME TO media_assets;
    CREATE INDEX media_by_block ON media_assets(block_id,page_id);
    CREATE INDEX media_by_page ON media_assets(page_id,modality);
    DELETE FROM sync_jobs WHERE job_type='mirror_asset';
    DROP TABLE local_asset_ingests; DROP TABLE asset_publish_leases; DROP TABLE asset_blobs;
  `);
}
