import { graphSchema } from '../dist/storage/knowledge-graph.js';
import { removeVectorCacheVersion } from './vector-generation-fixture.mjs';

// Rebuild the previous schema around real rows so earlier migrations still run in order.
export function restoreV6Schema(db) {
  removeVectorCacheVersion(db);
  db.exec(`DROP TABLE memory_reflection_scans; DROP TABLE memory_reflection_evidence; DROP TABLE memory_reflections; DROP TABLE memory_operations;
    DROP INDEX memory_scope_tier; DROP INDEX memory_bootstrap_scope; DROP INDEX memory_superseded_by; DROP INDEX memory_create_receipt;
    DROP INDEX edges_from; DROP INDEX edges_to; DROP INDEX edges_by_block; DROP INDEX memory_successor;
    ALTER TABLE knowledge_edges RENAME TO edges_v7;`);
  db.exec(graphSchema);
  db.exec(`INSERT INTO knowledge_edges SELECT * FROM edges_v7 WHERE edge_type IN ('inline_mention','property_relation','parent_page','backlink');
    DROP TABLE edges_v7;`);
  for (const column of [
    'memory_tier',
    'epistemic_status',
    'importance',
    'confidence',
    'occurred_at',
    'valid_from',
    'valid_until',
    'superseded_by_page_id',
    'access_count',
    'last_accessed_at',
  ])
    db.exec('ALTER TABLE sources DROP COLUMN ' + column);
  db.exec('PRAGMA user_version=6');
}
