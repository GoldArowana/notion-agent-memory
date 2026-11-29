import type { RetrievalProvider } from '../ai/embeddings.js';
import type { SearchInput } from '../domain/types.js';
import type { RetrievalInput, SearchHit } from '../storage/retrieval.js';
import { literalIdentifier } from '../storage/segmenter.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

const rrfConstant = 60;
const rerankLimit = 30;
const halfLifeMs = 180 * 86400_000;
type Mode = NonNullable<SearchInput['mode']>;
type DegradedStage = 'embedding' | 'reranker';

interface DenseCandidate {
  chunk_id: string;
  chunk_content_hash: string;
  similarity: number;
}

interface Evidence {
  mode: Mode;
  lexical_rank: number | null;
  lexical_score: number | null;
  semantic_rank: number | null;
  cosine: number | null;
  rrf_score: number;
  graph_boost: number;
  recency_boost: number;
  rerank_score: number | null;
  degraded_stages: readonly DegradedStage[];
}

export function citation(hit: SearchHit) {
  return {
    page_id: hit.page_id,
    block_id: hit.block_id,
    chunk_id: hit.chunk_id,
    asset_id: hit.asset_id,
    heading_path: hit.heading_path,
    url: hit.url,
    page_number: hit.page_number,
    start_ms: hit.start_ms,
    end_ms: hit.end_ms,
    time_range: hit.time_range,
    speaker: hit.speaker,
    chunk_kind: hit.chunk_kind,
    chunk_index: hit.chunk_index,
    context_before: hit.context_before,
    context_after: hit.context_after,
  };
}

export type RankedSearchHit = SearchHit & {
  retrieval: Evidence;
  additional_citations: ReturnType<typeof citation>[];
};

function evidence(mode: Mode, degraded: DegradedStage[]): Evidence {
  return {
    mode,
    lexical_rank: null,
    lexical_score: null,
    semantic_rank: null,
    cosine: null,
    rrf_score: 0,
    graph_boost: 0,
    recency_boost: 0,
    rerank_score: null,
    degraded_stages: degraded,
  };
}

function ageBoost(edited: string, now: number) {
  const age = now - Date.parse(edited);
  return Number.isFinite(age) ? 0.08 * Math.pow(0.5, Math.max(0, age) / halfLifeMs) : 0;
}

function compare(a: RankedSearchHit, b: RankedSearchHit) {
  return (
    b.score - a.score ||
    (a.retrieval.lexical_rank ?? Infinity) - (b.retrieval.lexical_rank ?? Infinity) ||
    a.chunk_id.localeCompare(b.chunk_id)
  );
}

function groupDuplicates(ranked: RankedSearchHit[], limit: number) {
  const primary = new Map<string, RankedSearchHit>();
  for (const hit of ranked) {
    // Equal passages on one page share a result. Every observed source location
    // remains accessible; different transcript windows and PDF pages remain separate.
    const key = JSON.stringify([
      hit.page_id,
      hit.chunk_kind,
      hit.chunk_content_hash,
      hit.page_number,
      hit.start_ms,
      hit.end_ms,
      hit.speaker,
    ]);
    const previous = primary.get(key);
    if (previous) previous.additional_citations.push(citation(hit));
    else if (primary.size < limit) primary.set(key, hit);
  }
  return [...primary.values()];
}

export class HybridSearch {
  constructor(
    private readonly store: Pick<SqliteStore, 'retrieval' | 'vectors'>,
    private readonly provider: RetrievalProvider,
    private readonly now: () => number = Date.now,
  ) {}

  private rank(
    input: RetrievalInput,
    mode: Mode,
    lexical: SearchHit[],
    dense: DenseCandidate[],
    degraded: DegradedStage[],
  ) {
    const byId = new Map<string, RankedSearchHit>();
    for (const [index, hit] of lexical.entries()) {
      const info = evidence(mode, degraded);
      info.lexical_rank = index + 1;
      info.lexical_score = hit.score;
      byId.set(hit.chunk_id, { ...hit, retrieval: info, additional_citations: [] });
    }
    const fresh = this.store.retrieval.hydrate(
      dense.map((row) => row.chunk_id),
      input,
    );
    const rows = new Map(fresh.map((hit) => [hit.chunk_id, hit]));
    for (const [index, match] of dense.entries()) {
      const hit = rows.get(match.chunk_id);
      if (!hit || hit.chunk_content_hash !== match.chunk_content_hash) continue;
      const ranked = byId.get(hit.chunk_id) ?? {
        ...hit,
        retrieval: evidence(mode, degraded),
        additional_citations: [],
      };
      ranked.retrieval.semantic_rank = index + 1;
      ranked.retrieval.cosine = match.similarity;
      byId.set(hit.chunk_id, ranked);
    }
    const identifier = literalIdentifier(input.query.trim());
    const hits = [...byId.values()];
    for (const hit of hits) {
      const e = hit.retrieval;
      const literal =
        e.lexical_rank !== null &&
        identifier?.test([hit.title, ...hit.heading_path, hit.excerpt].join('\n'));
      e.rrf_score =
        (e.lexical_rank === null ? 0 : (literal ? 2.25 : 1) / (rrfConstant + e.lexical_rank)) +
        (e.semantic_rank === null ? 0 : 1 / (rrfConstant + e.semantic_rank));
      hit.score =
        mode === 'lexical' ? e.lexical_score! : mode === 'semantic' ? e.cosine! : e.rrf_score;
    }
    hits.sort(compare);
    const pageIds = [...new Set(hits.map((h) => h.page_id))];
    const signals =
      mode === 'hybrid' && !input.memory
        ? this.store.retrieval.graphSignals(pageIds, pageIds.slice(0, 3))
        : undefined;
    const now = this.now();
    for (const hit of hits) {
      const info = hit.retrieval;
      const graph = signals?.get(hit.page_id);
      if (graph)
        info.graph_boost =
          0.05 * Math.min(2, graph.seedNeighbors) +
          Math.min(0.07, 0.012 * Math.log2(1 + graph.inbound));
      if (input.recency_boost) info.recency_boost = ageBoost(hit.last_edited_time, now);
      hit.score += Math.abs(hit.score) * (info.graph_boost + info.recency_boost);
    }
    return hits.sort(compare);
  }

  async search(input: RetrievalInput): Promise<RankedSearchHit[]> {
    const query = input.query.trim();
    if (!query) return [];
    const { vectors, retrieval } = this.store;
    const provider = this.provider;
    const model = provider.embeddingModel;
    const dims = provider.embeddingDimensions ?? undefined;
    const requested = input.mode ?? 'hybrid';
    if (!['hybrid', 'lexical', 'semantic'].includes(requested))
      throw new Error('Invalid search mode');
    if (requested === 'semantic' && !model)
      throw new Error('Semantic search requires a configured embedding provider');
    const limit = Math.min(100, Math.max(1, input.limit ?? 20));
    const depth = Math.min(200, Math.max(40, limit * 3));
    const degraded: DegradedStage[] = [];
    let dense: DenseCandidate[] = [];
    let mode: Mode = requested === 'semantic' ? 'semantic' : 'lexical';
    const current = () => !!model && vectors.isActive(model, dims, provider.embeddingProfile);
    if (requested !== 'lexical' && model && current() && vectors.hasCurrent(model, dims)) {
      if (!retrieval.hasEligibleChunk(input)) return [];
      let vector: number[] | undefined;
      try {
        [vector] = await provider.embed([query]);
        if (!vector) throw new Error('Missing query embedding');
      } catch {
        if (requested === 'semantic') throw new Error('Semantic query embedding failed');
        degraded.push('embedding');
      }
      if (vector && current()) {
        // Recheck filters after external work, before selecting or disclosing text.
        dense = vectors.nearest(model, vector, depth, retrieval.allowedChunkIds(input));
        if (dense.length) mode = requested;
      }
    }
    const lex = mode === 'semantic' ? [] : retrieval.lexical(input, depth);
    let ranked = this.rank(input, mode, lex, dense, degraded);
    if (provider.rerankModel && input.rerank !== false && ranked.length > 0) {
      const head = ranked.slice(0, rerankLimit);
      const currentDocuments = new Map(
        retrieval
          .hydrate(
            head.map((h) => h.chunk_id),
            input,
            true,
          )
          .map((h) => [h.chunk_id, h]),
      );
      const first = head.filter(
        (h) =>
          currentDocuments.get(h.chunk_id)?.chunk_content_hash === h.chunk_content_hash &&
          currentDocuments.get(h.chunk_id)?.content_hash === h.content_hash,
      );
      try {
        const documents = first.map((h) => {
          const doc = currentDocuments.get(h.chunk_id)!;
          return (
            '[' +
            [doc.title, doc.heading_path.join(' / '), doc.modality ?? doc.chunk_kind].join(' | ') +
            ']\n' +
            doc.rerank_text
          );
        });
        const result = documents.length
          ? await provider.rerank(query, documents, documents.length)
          : [];
        const order = new Map<string, { rank: number; score: number }>();
        for (const [rank, item] of result.entries()) {
          const hit = first[item.index];
          if (hit) order.set(hit.chunk_id, { rank, score: item.score });
        }
        for (const hit of ranked)
          hit.retrieval.rerank_score = order.get(hit.chunk_id)?.score ?? null;
        ranked.sort(
          (a, b) =>
            (order.get(a.chunk_id)?.rank ?? Infinity) - (order.get(b.chunk_id)?.rank ?? Infinity),
        );
      } catch {
        degraded.push('reranker');
      }
      if (mode !== 'lexical' && !current()) {
        if (requested === 'semantic') return [];
        return groupDuplicates(
          this.rank(input, 'lexical', retrieval.lexical(input, depth), [], ['embedding']),
          limit,
        );
      }
      // Reranking can take seconds. Only release fresh, still-authorized passages
      // with the exact same chunk and page version that the reranker observed.
      const visible = new Map(
        retrieval
          .hydrate(
            ranked.map((h) => h.chunk_id),
            input,
          )
          .map((h) => [h.chunk_id, h]),
      );
      ranked = ranked.flatMap((h) => {
        const hit = visible.get(h.chunk_id);
        return hit &&
          hit.chunk_content_hash === h.chunk_content_hash &&
          hit.content_hash === h.content_hash
          ? [{ ...hit, score: h.score, retrieval: h.retrieval, additional_citations: [] }]
          : [];
      });
    }
    return groupDuplicates(ranked, limit);
  }
}
