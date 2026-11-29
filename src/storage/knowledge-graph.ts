import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './transaction.js';
import { canonicalHash, normalizeId, type Block, type Source } from '../domain/types.js';

export function edgeSchema(cognitive: boolean) {
  return `
  CREATE TABLE knowledge_edges (
    edge_id TEXT PRIMARY KEY, from_page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
    to_page_id TEXT NOT NULL, edge_type TEXT NOT NULL CHECK(edge_type IN ('property_relation','inline_mention','parent_page','backlink'${cognitive ? ",'supersedes','contradicts','derived_from_episode','reinforces'" : ''})),
    property_name TEXT, source_block_id TEXT, snippet TEXT,
    FOREIGN KEY(source_block_id,from_page_id) REFERENCES blocks(block_id,page_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX edges_from ON knowledge_edges(from_page_id);
  CREATE INDEX edges_to ON knowledge_edges(to_page_id);
  CREATE INDEX edges_by_block ON knowledge_edges(source_block_id) WHERE source_block_id IS NOT NULL;
`;
}
export const graphSchema = edgeSchema(false);

type NativeBlock = Pick<Block, 'block_id' | 'rich_metadata'>;
export type CognitiveEdge = 'supersedes' | 'contradicts' | 'derived_from_episode' | 'reinforces';
type EdgeType = 'property_relation' | 'inline_mention' | 'parent_page' | 'backlink' | CognitiveEdge;
export interface GraphEdge {
  edge_id: string;
  from_page_id: string;
  to_page_id: string;
  edge_type: EdgeType;
  property_name: string | null;
  source_block_id: string | null;
  snippet: string | null;
}
export interface GraphNode {
  page_id: string;
  data_source_id: string | null;
  title: string | null;
  distance: number;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function visibleText(run: Record<string, unknown>): string {
  return String(
    run.plain_text ?? record(run.text).content ?? record(run.equation).expression ?? '',
  );
}

// Inspect native span arrays even in unsupported blocks, table cells and file captions.
// Links and literal strings that happen to look like mention Markdown are plain text.
function collectMentions(payload: unknown, add: (pageId: string, snippet: string) => void): void {
  if (!Array.isArray(payload)) {
    for (const [key, value] of Object.entries(record(payload))) {
      if (key !== 'children' && value !== null && typeof value === 'object')
        collectMentions(value, add);
    }
    return;
  }
  const targets: { id: string; offset: number }[] = [];
  const texts: string[] = [];
  let offset = 0;
  for (const item of payload) {
    const run = record(item);
    if (run.type === 'mention' && record(run.mention).type === 'page') {
      const id = record(record(run.mention).page).id;
      if (typeof id !== 'string') throw new Error('Notion page mention has no page ID');
      targets.push({ id: normalizeId(id), offset });
    } else if (
      run.type !== 'text' &&
      run.type !== 'mention' &&
      run.type !== 'equation' &&
      run.object !== 'block'
    ) {
      collectMentions(item, add);
    }
    const text = visibleText(run);
    texts.push(text);
    offset += text.length;
  }
  if (targets.length) {
    const text = texts.join('');
    for (const target of targets) {
      const start = Math.max(0, target.offset - 80);
      add(target.id, text.slice(start, start + 240));
    }
  }
}

function extractEdges(
  pageId: string,
  properties: Source['raw_properties'],
  blocks: Iterable<NativeBlock>,
) {
  const edges = new Map<string, GraphEdge>();
  function add(
    target: string,
    type: EdgeType,
    property: string | null,
    block: string | null,
    snippet: string | null,
    propertyId: string | null = null,
  ) {
    const to = normalizeId(target);
    const id = canonicalHash([
      pageId,
      to,
      type,
      propertyId,
      propertyId === null ? property : null,
      block,
    ]);
    if (!edges.has(id))
      edges.set(id, {
        edge_id: id,
        from_page_id: pageId,
        to_page_id: to,
        edge_type: type,
        property_name: property,
        source_block_id: block,
        snippet,
      });
  }
  for (const [name, value] of Object.entries(properties)) {
    const prop = record(value);
    if (prop.type !== 'relation') continue;
    if (!Array.isArray(prop.relation)) throw new Error('Invalid Notion relation property: ' + name);
    for (const item of prop.relation) {
      const id = record(item).id;
      if (typeof id !== 'string') throw new Error('Missing related Notion page ID');
      add(id, 'property_relation', name, null, null, typeof prop.id === 'string' ? prop.id : null);
    }
  }
  for (const block of blocks) {
    const id = normalizeId(block.block_id);
    collectMentions(block.rich_metadata, (to, snippet) =>
      add(to, 'inline_mention', null, id, snippet),
    );
  }
  return edges;
}

// An external/unindexed target is known only by its reference. Once a local page is deactivated,
// stop traversing its references in either direction, including through another active source.
const activeEdges = `FROM knowledge_edges e
  JOIN sources f ON f.page_id=e.from_page_id AND f.status='active'
  JOIN active_data_sources fd ON fd.data_source_id=f.data_source_id
  LEFT JOIN sources t ON t.page_id=e.to_page_id
  LEFT JOIN active_data_sources td ON td.data_source_id=t.data_source_id
  WHERE (t.page_id IS NULL OR (t.status='active' AND td.data_source_id IS NOT NULL))`;

export class KnowledgeGraph {
  constructor(private readonly db: DatabaseSync) {}
  private readonly statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private stmt(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /** Called inside the page snapshot transaction. Keep stable edges and update changed display labels or snippets. */
  replacePage(
    id: string,
    properties: Source['raw_properties'],
    blocks: Iterable<NativeBlock>,
  ): number {
    const pageId = normalizeId(id);
    const desired = extractEdges(pageId, properties, blocks);
    const save = this.stmt(`INSERT INTO knowledge_edges
      (edge_id,from_page_id,to_page_id,edge_type,property_name,source_block_id,snippet)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(edge_id) DO UPDATE SET snippet=excluded.snippet,property_name=excluded.property_name
      WHERE (knowledge_edges.snippet,knowledge_edges.property_name) IS NOT (excluded.snippet,excluded.property_name)`);
    for (const edge of desired.values()) {
      save.run(
        edge.edge_id,
        edge.from_page_id,
        edge.to_page_id,
        edge.edge_type,
        edge.property_name,
        edge.source_block_id,
        edge.snippet,
      );
    }
    const remove = this.stmt('DELETE FROM knowledge_edges WHERE edge_id=?');
    for (const row of this.stmt(
      "SELECT edge_id FROM knowledge_edges WHERE from_page_id=? AND edge_type IN ('property_relation','inline_mention','parent_page','backlink')",
    ).all(pageId)) {
      if (!desired.has(String(row.edge_id))) remove.run(row.edge_id!);
    }
    return desired.size;
  }

  count(): number {
    return Number(this.stmt('SELECT count(*) AS n ' + activeEdges).get()!.n);
  }

  neighbors(id: string, depth: 1 | 2 = 1) {
    if (depth !== 1 && depth !== 2) throw new Error('Graph depth must be 1 or 2');
    return transaction(this.db, () => this.readNeighbors(normalizeId(id), depth), 'read');
  }

  private readNeighbors(pageId: string, depth: 1 | 2) {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge & { url: string }>();
    const seed = this.stmt(
      `SELECT title,s.data_source_id FROM sources s JOIN active_data_sources d USING(data_source_id)
      WHERE s.page_id=? AND s.status='active'`,
    ).get(pageId);
    if (seed)
      nodes.set(pageId, {
        page_id: pageId,
        title: String(seed.title),
        data_source_id: String(seed.data_source_id),
        distance: 0,
      });
    let frontier = [pageId];
    const adjacent = this
      .stmt(`SELECT e.*,f.title AS from_title,f.data_source_id AS from_ds,t.title AS to_title,t.data_source_id AS to_ds
      ${activeEdges}
      AND (e.from_page_id IN (SELECT value FROM json_each(?)) OR e.to_page_id IN (SELECT value FROM json_each(?)))
      ORDER BY e.edge_id`);
    for (let distance = 1; distance <= depth && frontier.length; distance++) {
      const json = JSON.stringify(frontier);
      frontier = [];
      for (const row of adjacent.iterate(json, json)) {
        const { from_title, from_ds, to_title, to_ds, ...columns } = row;
        const edge = columns as unknown as GraphEdge;
        if (edges.has(edge.edge_id)) continue;
        const url =
          'https://www.notion.so/' +
          edge.from_page_id.replaceAll('-', '') +
          (edge.source_block_id ? '#' + edge.source_block_id.replaceAll('-', '') : '');
        edges.set(edge.edge_id, { ...edge, url });
        for (const [key, title, ds] of [
          [edge.from_page_id, from_title, from_ds],
          [edge.to_page_id, to_title, to_ds],
        ] as const) {
          if (nodes.has(key)) continue;
          nodes.set(key, {
            page_id: key,
            title: title === null ? null : String(title),
            data_source_id: ds === null ? null : String(ds),
            distance: key === pageId ? 0 : distance,
          });
          if (key !== pageId) frontier.push(key);
        }
      }
    }
    return {
      page_id: pageId,
      depth,
      nodes: [...nodes.values()].sort(
        (a, b) => a.distance - b.distance || a.page_id.localeCompare(b.page_id),
      ),
      edges: [...edges.values()],
    };
  }
}

/** V2 already retained native property and block payloads; migration requires no network reads. */
export function backfillKnowledgeEdges(db: DatabaseSync): void {
  const graph = new KnowledgeGraph(db);
  const blocks = db.prepare(
    `SELECT block_id,json_extract(rich_metadata_json,'$.native') AS native FROM blocks WHERE page_id=?`,
  );
  for (const row of db.prepare('SELECT page_id,raw_properties_json FROM sources').iterate()) {
    const id = String(row.page_id);
    const native = blocks.all(id).map((block) => ({
      block_id: String(block.block_id),
      rich_metadata: JSON.parse(String(block.native)) as Block['rich_metadata'],
    }));
    graph.replacePage(id, JSON.parse(String(row.raw_properties_json)), native);
  }
}
