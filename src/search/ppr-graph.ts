import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Modality } from '../domain/types.js';
import { memoryWhere, type MemoryFilter } from '../storage/memory-store.js';

interface Seed {
  page_id: string;
  relevance: number;
}
export interface GraphActivation {
  page_id: string;
  probability: number;
  hops: number;
}

const damping = 0.85;
const maxNodes = 256;
const maxArcs = 2048;
const steps = 12;
// Repeated mentions between the same two pages contribute only their strongest edge.
const weights = {
  supersedes: 1.4,
  property_relation: 1,
  inline_mention: 0.65,
  derived_from_episode: 1.2,
};
const edgeWeight =
  'CASE e.edge_type ' +
  Object.entries(weights)
    .map(([type, weight]) => "WHEN '" + type + "' THEN " + weight)
    .join(' ') +
  ' END';

type FrontierNode = [id: string, scope: string, edited: string];

/** Build a bounded three-hop graph inside the caller's permission/validity snapshot.
 * Only prepared SQL survives between recalls. Unregistered, expired, untrusted or otherwise
 * hidden intermediaries cannot transmit probability. A reverse link has 60% of its forward weight. */
export class PprGraph {
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {}

  private stmt(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  private visible(filter: MemoryFilter, modality?: Modality) {
    // Explicit history permits a superseded page only during its own validity interval.
    const where = memoryWhere({ ...filter, include_history: false });
    const sql = `visible AS NOT MATERIALIZED (
      SELECT s.page_id,s.scope,s.last_edited_time FROM sources s JOIN active_data_sources d USING(data_source_id)
      WHERE s.status='active' AND s.trust_tier<>'external_untrusted'${where.sql}
      ${modality ? 'AND EXISTS (SELECT 1 FROM media_assets a WHERE a.page_id=s.page_id AND a.modality=?)' : ''}
    )`;
    return { sql, params: [...where.params, ...(modality ? [modality] : [])] };
  }

  private neighbors(
    frontier: FrontierNode[],
    visible: ReturnType<PprGraph['visible']>,
    historicalAt: string | undefined,
    limit: number,
  ) {
    // Each origin was admitted in this same SQLite snapshot. Materialize the small
    // frontier and probe edge and page primary keys before evaluating peer visibility.
    // A native link is proven by its owner's last edit. Locally inferred edges have no
    // historical creation receipt; use those only for present-day spreading activation.
    const evidence = historicalAt
      ? " AND e.edge_type IN ('property_relation','inline_mention')"
      : '';
    const edges = `WITH ${visible.sql},
    frontier(id,scope,edited) AS MATERIALIZED (SELECT value->>0,value->>1,value->>2 FROM json_each(?)),
    links(origin,peer,scope,edited,w,reverse) AS (
      SELECT f.id,e.to_page_id,f.scope,f.edited,${edgeWeight},0 FROM frontier f CROSS JOIN knowledge_edges e ON e.from_page_id=f.id${evidence}
      UNION ALL SELECT f.id,e.from_page_id,f.scope,f.edited,${edgeWeight},1 FROM frontier f CROSS JOIN knowledge_edges e ON e.to_page_id=f.id${evidence}
    )
    SELECT l.origin,l.peer,b.scope,b.last_edited_time,max(CASE l.reverse WHEN 0 THEN w ELSE w*0.6 END) AS outbound,
      max(CASE l.reverse WHEN 0 THEN w*0.6 ELSE w END) AS inbound
    FROM links l CROSS JOIN visible b ON b.page_id=l.peer AND b.scope=l.scope
    WHERE w IS NOT NULL AND l.origin<>l.peer
    ${historicalAt ? 'AND (CASE l.reverse WHEN 0 THEN l.edited ELSE b.last_edited_time END)<=?' : ''}
    GROUP BY l.origin,l.peer ORDER BY outbound DESC,l.origin,l.peer LIMIT ?`;
    return this.stmt(edges).all(
      ...visible.params,
      JSON.stringify(frontier),
      ...(historicalAt ? [historicalAt] : []),
      limit,
    );
  }

  spread(
    seeds: readonly Seed[],
    filter: MemoryFilter,
    modality?: Modality,
    historical = false,
  ): GraphActivation[] {
    if (!seeds.length) return [];
    const top = new Map<string, number>();
    for (const s of seeds) {
      if (!Number.isFinite(s.relevance) || s.relevance <= 0 || top.has(s.page_id)) continue;
      top.set(s.page_id, s.relevance);
      if (top.size === 8) break;
    }
    if (!top.size) return [];
    const visible = this.visible(filter, modality);
    const admitted = this.stmt(
      `WITH ${visible.sql} SELECT v.* FROM json_each(?) j
      CROSS JOIN visible v ON v.page_id=j.value`,
    ).all(...visible.params, JSON.stringify([...top.keys()]));
    let frontier: FrontierNode[] = admitted.map((r) => [
      String(r.page_id),
      String(r.scope),
      String(r.last_edited_time),
    ]);
    const ids = frontier.map(([id]) => id);
    const index = new Map(ids.map((id, i) => [id, i]));
    const hops = ids.map(() => 0);
    const arcs = ids.map(() => new Map<number, number>());
    let remainingArcs = maxArcs;
    for (let level = 1; level <= 3 && frontier.length && remainingArcs >= 2; level++) {
      const next: FrontierNode[] = [];
      for (const row of this.neighbors(
        frontier,
        visible,
        historical ? filter.as_of_iso : undefined,
        remainingArcs / 2,
      )) {
        const i = index.get(String(row.origin))!;
        const peer = String(row.peer);
        let j = index.get(peer);
        if (j === undefined) {
          if (ids.length === maxNodes) continue;
          j = ids.length;
          index.set(peer, j);
          ids.push(peer);
          hops.push(level);
          arcs.push(new Map());
          next.push([peer, String(row.scope), String(row.last_edited_time)]);
        }
        if (!arcs[i]!.has(j)) remainingArcs -= 2;
        arcs[i]!.set(j, Number(row.outbound));
        arcs[j]!.set(i, Number(row.inbound));
      }
      frontier = next;
    }
    if (remainingArcs === maxArcs) return [];
    // Dangling seeds retain their personalization mass and redistribute it through v.
    let seedSum = 0;
    const teleport = new Float64Array(ids.length);
    for (let i = 0; i < admitted.length; i++) {
      const relevance = top.get(ids[i]!)!;
      teleport[i] = relevance;
      seedSum += relevance;
    }
    for (let i = 0; i < admitted.length; i++) teleport[i] = teleport[i]! / seedSum;
    let rank = teleport.slice(),
      next = new Float64Array(ids.length);
    for (const links of arcs) {
      let sum = 0;
      for (const w of links.values()) sum += w;
      for (const [peer, w] of links) links.set(peer, w / sum);
    }
    for (let step = 0; step < steps; step++) {
      let restart = 1 - damping;
      next.fill(0);
      for (const [i, links] of arcs.entries()) {
        const mass = damping * rank[i]!;
        if (!links.size) {
          restart += mass;
          continue;
        }
        for (const [j, weight] of links) next[j] = next[j]! + mass * weight;
      }
      for (let i = 0; i < admitted.length; i++) next[i] = next[i]! + restart * teleport[i]!;
      [rank, next] = [next, rank];
    }
    return ids
      .map((page_id, i) => ({ page_id, probability: rank[i]!, hops: hops[i]! }))
      .filter((hit) => hit.probability > 0)
      .sort((a, b) => b.probability - a.probability || a.page_id.localeCompare(b.page_id));
  }
}
