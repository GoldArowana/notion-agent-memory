import type { DatabaseSync } from 'node:sqlite';

/** A second process may broaden the persisted registry; each bound reader retains its own scope. */
export function ensureSourceScope(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS connection_source_ids (data_source_id TEXT PRIMARY KEY) STRICT;
    CREATE TEMP VIEW IF NOT EXISTS active_data_sources AS
      SELECT d.* FROM main.data_sources d WHERE d.enabled=1 AND
        (NOT EXISTS (SELECT 1 FROM connection_source_ids) OR
         d.data_source_id IN (SELECT data_source_id FROM connection_source_ids));
  `);
}
