export function removeVectorCacheVersion(db) {
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'vector_cache_*'")
    .all()) {
    db.exec('DROP TRIGGER ' + name);
  }
  db.exec("DELETE FROM sync_state WHERE key='vector_cache_version'");
}
