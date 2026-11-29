import { cpus, platform, arch } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PprGraph } from '../dist/search/ppr-graph.js';
import { initialize } from '../dist/storage/schema.js';
import { ensureSourceScope } from '../dist/storage/source-scope.js';
import { transaction } from '../dist/storage/transaction.js';

// Synthetic graph with a local relation ring and longer-range mention and provenance edges.
// Each timed query includes snapshot admission, three adjacency expansions and 12 PageRank iterations.
const db = new DatabaseSync(':memory:');
const count = 20_000;
const stamp = '2026-01-01T00:00:00.000Z';
function id(i) {
  return '00000000-0000-4000-8000-' + String(i % count).padStart(12, '0');
}
try {
  initialize(db);
  ensureSourceScope(db);
  db.exec("INSERT INTO data_sources(data_source_id,role) VALUES('benchmark','sources')");
  const page =
    db.prepare(`INSERT INTO sources(page_id,data_source_id,title,kind,scope,tags_json,source_url,status,last_edited_time,
    content_hash,synced_at,raw_properties_json,trust_tier,valid_from,occurred_at)
    VALUES(?,'benchmark','Benchmark','note','project','[]','','active',?,'h',?,'{}','human_authored',?,?)`);
  const edge = db.prepare(
    'INSERT INTO knowledge_edges(edge_id,from_page_id,to_page_id,edge_type) VALUES(?,?,?,?)',
  );
  transaction(db, () => {
    for (let i = 0; i < count; i++) page.run(id(i), stamp, stamp, stamp, stamp);
    for (let i = 0; i < count; i++) {
      for (const [hop, type] of [
        [1, 'property_relation'],
        [47, 'inline_mention'],
        [997, 'derived_from_episode'],
      ]) {
        edge.run(i + '-' + hop, id(i), id(i + hop), type);
      }
    }
  });
  const graph = new PprGraph(db),
    filter = { scope: 'project', as_of_iso: stamp };
  function query(i) {
    const start = performance.now();
    const results = transaction(
      db,
      () =>
        graph.spread(
          [
            { page_id: id(i), relevance: 1 },
            { page_id: id(i + 1999), relevance: 0.5 },
          ],
          filter,
        ),
      'read',
    );
    const duration = performance.now() - start;
    if (!results.some((r) => r.hops === 3)) throw new Error('Incomplete three-hop recall');
    return { duration, nodes: results.length };
  }
  const cold = query(0);
  for (let i = 0; i < 8; i++) query(i * 101);
  const warm = Array.from({ length: 31 }, (_, i) => query(i * 109))
    .map((r) => r.duration)
    .sort((a, b) => a - b);
  console.log(
    `${process.version} on ${platform()} ${arch()}, ${cpus()[0].model}; ${count} pages, ${3 * count} edges, 2 seeds, ${cold.nodes} visited pages`,
  );
  console.log(
    `cold ${cold.duration.toFixed(2)} ms, warm p50 ${warm[15].toFixed(2)} ms, p95 ${warm[29].toFixed(2)} ms (31 queries)`,
  );
} finally {
  db.close();
}
