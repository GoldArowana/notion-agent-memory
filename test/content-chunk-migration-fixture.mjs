// Reconstruct the Step 4 FTS projection in old migration fixtures. Preserve title and
// block rowids, including gaps, so upgrades exercise the same SQLite file and postings.
export function restoreV4SearchSchema(db) {
  const triggers = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name IN ('chunk_index_insert','chunk_index_delete','chunk_index_update')",
    )
    .all();
  db.exec(`
    DELETE FROM content_chunks WHERE asset_id IS NOT NULL;
    DROP TRIGGER discard_replaced_asset_chunks;
    DROP TRIGGER chunk_index_insert; DROP TRIGGER chunk_index_delete; DROP TRIGGER chunk_index_update;
    DROP INDEX chunks_by_page;
    ALTER TABLE search_chunks RENAME TO search_chunks_v5;
    CREATE TABLE search_chunks (
      rowid INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
      block_id TEXT UNIQUE REFERENCES blocks(block_id) ON DELETE CASCADE,
      title TEXT NOT NULL,tags TEXT NOT NULL,content TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX page_title_chunk ON search_chunks(page_id) WHERE block_id IS NULL;
    CREATE INDEX chunks_by_page ON search_chunks(page_id);
    INSERT INTO search_chunks(rowid,page_id,block_id,title,tags,content)
      SELECT rowid,page_id,block_id,title,tags,content FROM search_chunks_v5;
    DROP TABLE search_chunks_v5; DROP TABLE content_chunks;
  `);
  for (const row of triggers) db.exec(row.sql);
}
