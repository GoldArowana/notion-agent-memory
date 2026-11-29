// Recreate the five-column v5 external-content FTS index using its original rowids.
export function restoreV5Retrieval(db) {
  db.exec(`
    DROP TRIGGER chunk_index_insert; DROP TRIGGER chunk_index_delete; DROP TRIGGER chunk_index_update;
    DROP TABLE chunks_fts; ALTER TABLE search_chunks DROP COLUMN heading;
    CREATE VIRTUAL TABLE chunks_fts USING fts5(page_id UNINDEXED,block_id UNINDEXED,title,tags,content,
      content='search_chunks',content_rowid='rowid',tokenize='unicode61');
    INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');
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
  `);
}
