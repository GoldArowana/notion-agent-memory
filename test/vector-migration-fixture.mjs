import { migrateAnalysisJobs } from '../dist/storage/sync-jobs.js';
import { restoreV5Retrieval } from './retrieval-migration-fixture.mjs';
import { restoreV6Schema } from './memory-migration-fixture.mjs';

// Keep the preexisting queue/receipts while returning synthetic fixtures to the Step 5 schema.
export function restoreV5Schema(db) {
  restoreV6Schema(db);
  db.exec(`DROP INDEX pending_write_repairs; ALTER TABLE write_operations DROP COLUMN repair_source_id;
    DROP TRIGGER embedding_chunk_insert; DROP TRIGGER embedding_chunk_update;
    DROP TRIGGER embedding_chunk_move_or_empty; DROP TRIGGER embedding_chunk_delete;
    DROP TRIGGER invalidate_chunk_embedding; DROP TABLE chunk_embeddings;
    DELETE FROM sync_jobs WHERE job_type='embed_chunks';
    DELETE FROM sync_state WHERE key IN ('embedding_profile','embedding_generation');`);
  const cleanup = db
    .prepare("SELECT sql FROM sqlite_schema WHERE name='retire_deleted_analysis'")
    .get().sql;
  db.exec('DROP TRIGGER retire_deleted_analysis');
  migrateAnalysisJobs(db);
  db.exec(cleanup);
  restoreV5Retrieval(db);
}
