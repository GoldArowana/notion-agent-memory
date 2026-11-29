import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { companionSchema } from './companion-journal.js';
import { migrateContentChunks } from './content-chunks.js';
import { migrateAnalysisJobs } from './sync-jobs.js';

export function migratePerception(db: DatabaseSync): void {
  migrateAnalysisJobs(db);
  db.exec(`
    CREATE TABLE blob_ai_extractions (
      blob_sha256 TEXT PRIMARY KEY REFERENCES asset_blobs(sha256) ON DELETE CASCADE,
      modality TEXT NOT NULL CHECK(modality IN('image','audio','video','pdf')),
      provider_model TEXT NOT NULL, summary TEXT NOT NULL,full_text TEXT NOT NULL,
      structured_segments_json TEXT NOT NULL CHECK(json_type(structured_segments_json)='array'),
      extracted_tags_json TEXT NOT NULL CHECK(json_type(extracted_tags_json)='array'),
      extracted_at TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0)
    ) STRICT;
    CREATE TABLE blob_ai_leases (
      blob_sha256 TEXT PRIMARY KEY REFERENCES asset_blobs(sha256) ON DELETE CASCADE,
      token TEXT NOT NULL,expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE blob_ai_dispatches (
      blob_sha256 TEXT PRIMARY KEY REFERENCES asset_blobs(sha256) ON DELETE CASCADE,
      token TEXT NOT NULL
    ) STRICT;
    ALTER TABLE media_assets ADD COLUMN ai_revision INTEGER;
  `);
  migrateContentChunks(db);
  db.exec(companionSchema);
  db.exec(`CREATE TRIGGER retire_deleted_analysis AFTER DELETE ON media_assets BEGIN
    UPDATE sync_jobs SET status='completed',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE job_type='analyze_asset' AND status='queued' AND target_id=OLD.block_id;
    END`);
  // Only verified vault blobs can be analyzed; retain legacy OCR/URI values as received.
  db.exec(
    `UPDATE media_assets SET processing_status='pending_ai' WHERE modality IN ('image','audio','video','pdf') AND blob_sha256 IS NOT NULL;
     UPDATE media_assets SET processing_status='mirrored' WHERE modality='file' AND blob_sha256 IS NOT NULL AND processing_status='pending_ai'`,
  );
  const enqueue =
    db.prepare(`INSERT INTO sync_jobs(job_id,job_type,target_id,priority,status,next_run_at,payload_json,created_at,updated_at)
    VALUES(?,'analyze_asset',?,0,'queued',?,'{}',?,?)`);
  const now = new Date().toISOString();
  for (const row of db
    .prepare(
      `SELECT m.block_id FROM media_assets m JOIN sources s USING(page_id)
    JOIN data_sources d USING(data_source_id) WHERE m.processing_status='pending_ai' AND m.blob_sha256 IS NOT NULL
    AND m.modality IN ('image','audio','video','pdf') AND s.status='active' AND d.enabled=1`,
    )
    .iterate())
    enqueue.run(randomUUID(), row.block_id!, now, now, now);
}
