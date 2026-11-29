import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { backfillKnowledgeEdges } from '../dist/storage/knowledge-graph.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const id = (n) => 'e1000000-0000-4000-8000-' + String(n).padStart(12, '0');
const first = id(90),
  second = id(91);
const when = '2026-01-01T00:00:00.000Z';
const mention = (n, label) => ({
  type: 'mention',
  mention: { type: 'page', page: { id: id(n).replaceAll('-', '').toUpperCase() } },
  plain_text: label,
});
const text = (content) => ({ type: 'text', text: { content } });
const relation = (...ids) => ({ type: 'relation', relation: ids.map((n) => ({ id: id(n) })) });
function page(n, dataSource = first, properties = {}, blockData = []) {
  return {
    source: {
      page_id: id(n),
      data_source_id: dataSource,
      title: 'Page ' + n,
      kind: 'note',
      scope: '',
      tags: [],
      source_url: '',
      status: 'active',
      last_edited_time: when,
      content_hash: 'hash' + n,
      synced_at: when,
      raw_properties: properties,
    },
    blocks: blockData.map(([type, raw], i) => ({
      block_id: id(n * 100 + i + 1),
      page_id: id(n),
      parent_block_id: null,
      position: i,
      block_type: type,
      rich_metadata: raw,
      plain_text: 'Search content',
      markdown_fragment: 'content',
      last_edited_time: when,
    })),
    media_assets: [],
  };
}
function make(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notion-graph-'));
  const filename = join(dir, 'graph.sqlite');
  const store = new SqliteStore(filename);
  store.bind(first, [second]);
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys=ON');
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db, graph: store.graph };
}

test('graph resolves both directions across data sources and returns precise mention evidence over two hops', (t) => {
  const { store, graph } = make(t);
  const a = page(1, first, { Research: relation(2, 2, 9) }, [
    [
      'future_block',
      {
        cells: [
          [
            text('prefix'.repeat(90)),
            mention(2, 'Target Two'),
            text(' findings '),
            mention(2, 'Target Two'),
          ],
        ],
      },
    ],
    ['image', { caption: [mention(3, 'diagram topic')] }],
    [
      'paragraph',
      {
        rich_text: [
          text('@[External](notion://page/' + id(12) + ')'),
          { type: 'mention', mention: { type: 'user', user: { id: id(13) } } },
        ],
      },
    ],
  ]);
  store.upsertPage(a);
  assert.equal(graph.count(), 4);
  const unresolved = graph.neighbors(id(9));
  assert.deepEqual(
    unresolved.nodes.map((n) => [n.page_id, n.title]),
    [
      [id(9), null],
      [id(1), 'Page 1'],
    ],
  );
  store.upsertPage(page(2, second, { Cites: relation(4) }));
  store.upsertPage(page(3, second, { Loop: relation(1) }));
  store.upsertPage(page(4));
  const direct = graph.neighbors(id(2), 1);
  assert.deepEqual(
    direct.nodes.map((n) => [n.page_id, n.distance]),
    [
      [id(2), 0],
      [id(1), 1],
      [id(4), 1],
    ],
  );
  assert.equal(direct.nodes[0].data_source_id, second);
  const backlink = direct.edges.find((e) => e.edge_type === 'inline_mention');
  assert.equal(backlink.from_page_id, id(1));
  assert.equal(backlink.source_block_id, id(101));
  assert.ok(backlink.snippet.includes('Target Two findings'));
  assert.equal(
    backlink.url,
    'https://www.notion.so/' + id(1).replaceAll('-', '') + '#' + id(101).replaceAll('-', ''),
  );
  const relationEdge = direct.edges.find((e) => e.property_name === 'Research');
  assert.equal(relationEdge.to_page_id, id(2));
  assert.equal(relationEdge.source_block_id, null);
  const extended = graph.neighbors(id(2), 2);
  assert.equal(extended.nodes.find((n) => n.page_id === id(3)).distance, 2);
  assert.equal(extended.nodes.find((n) => n.page_id === id(9)).title, null);
  assert.equal(extended.edges.length, 6);
  assert.equal(new Set(extended.edges.map((e) => e.edge_id)).size, 6);
  assert.throws(() => graph.neighbors(id(2), 3), /depth/i);
});

test('removed relations are dropped, surviving edge identity survives reindex and a failed page update rolls back', (t) => {
  const { store, graph, db } = make(t);
  const a = page(1, first, { Cites: relation(2, 3) }, [
    ['paragraph', { rich_text: [text('see '), mention(2, 'Topic')] }],
  ]);
  store.upsertPage(a);
  const old = graph.neighbors(id(1)).edges;
  const edgeId = old.find((edge) => edge.source_block_id).edge_id;
  const rowid = () =>
    db.prepare('SELECT rowid FROM knowledge_edges WHERE edge_id=?').get(edgeId).rowid;
  const originalRowid = rowid();
  a.source.raw_properties = { Cites: relation(2) };
  a.blocks[0].rich_metadata.rich_text = [text('updated '), mention(2, 'Topic')];
  store.upsertPage(a);
  assert.equal(graph.count(), 2);
  assert.equal(rowid(), originalRowid);
  assert.match(
    graph.neighbors(id(1)).edges.find((e) => e.edge_id === edgeId).snippet,
    /updated Topic/,
  );
  const corrupt = structuredClone(a);
  corrupt.source.title = 'Unexpected title';
  corrupt.source.raw_properties = {
    Invalid: relation(4),
    Broken: { type: 'relation', relation: [{ id: 'not-a-uuid' }] },
  };
  assert.throws(() => store.upsertPage(corrupt), /UUID/);
  assert.equal(store.getPage(id(1)).source.title, a.source.title);
  assert.equal(graph.count(), 2);
  db.exec('DELETE FROM knowledge_edges');
  backfillKnowledgeEdges(db);
  assert.equal(graph.count(), 2);
  assert.match(
    graph.neighbors(id(1)).edges.find((e) => e.edge_id === edgeId).snippet,
    /updated Topic/,
  );
  a.blocks = [];
  store.upsertPage(a);
  assert.equal(graph.count(), 1);
  db.prepare('DELETE FROM sources WHERE page_id=?').run(id(1));
  assert.equal(graph.count(), 0);
});

test('an archive or disabled data source hides incoming and outgoing graph evidence and re-sync restores it', (t) => {
  const { store, graph } = make(t);
  const a = page(1, first, { Topic: relation(2, 7) });
  const b = page(2, second, { Back: relation(1) });
  store.upsertPage(a);
  store.upsertPage(b);
  assert.equal(graph.count(), 3);
  store.markArchived(id(2));
  assert.equal(graph.count(), 1);
  assert.deepEqual(graph.neighbors(id(2), 2).nodes, []);
  assert.equal(graph.neighbors(id(1), 2).edges.length, 1);
  store.upsertPage(b);
  assert.equal(graph.count(), 3);
  store.bind(first, []);
  assert.equal(graph.count(), 1);
  assert.deepEqual(graph.neighbors(id(2)).edges, []);
  store.bind(first, [second]);
  assert.equal(graph.count(), 1);
  store.upsertPage(b);
  assert.equal(graph.count(), 3);
});

test('a native relation property rename preserves the graph edge identity and updates its display label', (t) => {
  const { store, graph } = make(t);
  const prop = { ...relation(2), id: 'y%3A3G' };
  const a = page(1, first, { Sources: prop });
  store.upsertPage(a);
  const [original] = graph.neighbors(id(1)).edges;
  a.source.raw_properties = { 'Related Sources': prop };
  store.upsertPage(a);
  const [changed] = graph.neighbors(id(1)).edges;
  assert.equal(changed.edge_id, original.edge_id);
  assert.equal(changed.property_name, 'Related Sources');
});
