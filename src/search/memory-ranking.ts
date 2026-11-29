import { MEMORY_TIERS, type MemoryTier, type Modality } from '../domain/types.js';
import { memoryActivation } from './memory-activation.js';
import type { MemoryFilter, MemoryRecord } from '../storage/memory-store.js';
import type { RetrievalInput, SearchHit } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { citation, type HybridSearch, type RankedSearchHit } from './hybrid-search.js';
import { packRecall, type DetailLevel } from '../service/memory-disclosure.js';
import type { ConsumeAlerts } from '../service/prospective-memory.js';
import { isUntrustedPassage, untrustedEnvelope } from '../security/memory-trust.js';

export interface RecallInput {
  query: string;
  context_query?: string;
  detail_level?: DetailLevel;
  max_tokens?: number;
  scope?: string;
  tiers?: MemoryTier[];
  modality?: Modality;
  as_of_iso?: string;
  include_superseded?: boolean;
  include_history?: boolean;
  reinforce?: boolean;
  limit?: number;
}

export interface BootstrapInput {
  context_query?: string;
  scope?: string;
  max_tokens?: number;
}

type DecayingTier = Exclude<MemoryTier, 'core'>;
const defaultDays = { episodic: 14, semantic: 180, procedural: 365 };
export interface RankingOptions {
  now?: () => number;
  halfLives?: Partial<Record<DecayingTier, number>>;
}

export function loadMemoryRankingConfig(env: NodeJS.ProcessEnv): RankingOptions {
  const halfLives = { ...defaultDays };
  for (const tier of Object.keys(defaultDays) as DecayingTier[]) {
    const name = 'KB_MEMORY_' + tier.toUpperCase() + '_HALF_LIFE_DAYS';
    const raw = env[name]?.trim();
    if (!raw) continue;
    const days = Number(raw);
    if (!Number.isFinite(days) || days <= 0) throw new Error(name + ' must be positive and finite');
    halfLives[tier] = days;
  }
  return { halfLives };
}

function bounded(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error('Expected an integer between 1 and ' + max);
  return value;
}

function activation(m: MemoryRecord, at: number, halfLives: Record<DecayingTier, number>) {
  return memoryActivation(
    at,
    m.occurred_at,
    m.last_accessed_at,
    m.access_count,
    m.importance,
    m.memory_tier === 'core' ? null : halfLives[m.memory_tier],
  );
}

/** A UTF-8 byte budget provides a conservative bound for byte-fallback tokenizers,
 * without coupling session bootstrap to a particular model or a tokenizer download. */
function clip(text: string, bytes: number) {
  if (Buffer.byteLength(text) <= bytes) return text;
  let end = 0,
    used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > bytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

type Access = { page_id: string; scope: string; count: number; at: string };
export type MemoryHit = SearchHit & {
  memory: Omit<MemoryRecord, keyof SearchHit>;
  memory_score: number;
  activation: number;
  relevance: number;
  matched_via: 'retrieval' | 'supersedes' | 'ppr';
  graph_activation?: number;
  graph_hops?: number;
  retrieval: RankedSearchHit['retrieval'] | null;
  additional_citations: ReturnType<typeof citation>[];
};

export class MemoryRanking {
  private readonly now: () => number;
  private readonly halfLives: Record<DecayingTier, number>;
  private readonly pending = new Map<string, Access>();
  private timer: NodeJS.Timeout | undefined;
  private retryMs = 100;

  constructor(
    private readonly store: Pick<SqliteStore, 'memory' | 'retrieval' | 'disclosure'>,
    private readonly hybrid: Pick<HybridSearch, 'search'>,
    options: RankingOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.halfLives = { ...defaultDays, ...options.halfLives };
    if (Object.values(this.halfLives).some((days) => !Number.isFinite(days) || days <= 0))
      throw new Error('Memory half-lives must be positive and finite');
  }

  async recall(input: RecallInput, consume?: ConsumeAlerts) {
    const query = input.query.trim();
    if (!query) throw new Error('Memory recall requires a query');
    const limit = bounded(input.limit ?? 10, 100);
    if (input.tiers && (!input.tiers.length || input.tiers.some((t) => !MEMORY_TIERS.includes(t))))
      throw new Error('Invalid memory tiers');
    const at = input.as_of_iso === undefined ? this.now() : Date.parse(input.as_of_iso);
    if (!Number.isFinite(at)) throw new Error('Invalid as_of_iso');
    const history = !!(input.include_history || input.include_superseded);
    const memory: MemoryFilter = {
      ...(input.as_of_iso === undefined ? {} : { as_of_iso: new Date(at).toISOString() }),
      include_history: history,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.tiers ? { tiers: input.tiers } : {}),
    };
    const search: RetrievalInput = {
      query,
      limit: 100,
      memory,
      memoryNow: () => new Date(this.now()).toISOString(),
      ...(input.modality ? { modality: input.modality } : {}),
    };
    const matches = await this.hybrid.search(search);
    const fire =
      input.context_query && !history && input.as_of_iso === undefined ? consume : undefined;
    const { result, access } = this.store.retrieval.withSnapshot(
      () => {
        const finalTime = input.as_of_iso === undefined ? this.now() : at;
        const verified = { ...memory, as_of_iso: new Date(finalTime).toISOString() };
        const ranked = this.assemble(
          matches,
          { ...search, memory: verified },
          verified,
          finalTime,
          limit,
          history,
          input.as_of_iso !== undefined,
        );
        const result = packRecall(ranked, this.store.disclosure, input, fire);
        const delivered = new Set(result.hits.map((h) => h.page_id));
        return { result, access: ranked.hits.filter((h) => delivered.has(h.page_id)) };
      },
      fire ? 'write' : 'read',
    );
    if (input.reinforce !== false && access.length) this.rememberAccess(access);
    return result;
  }

  private assemble(
    matches: RankedSearchHit[],
    search: RetrievalInput,
    memory: MemoryFilter,
    at: number,
    limit: number,
    history: boolean,
    historical: boolean,
  ) {
    const { retrieval } = this.store;
    const pages = new Map(
      this.store.memory
        .list({ ...memory, page_ids: matches.map((h) => h.page_id) })
        .map((m) => [m.page_id, m]),
    );
    const ids = matches.flatMap((h) => [
      h.chunk_id,
      ...h.additional_citations.map((c) => c.chunk_id),
    ]);
    const hydrated = new Map(
      retrieval.hydrate([...new Set(ids)], search).map((h) => [h.chunk_id, h]),
    );
    const verified = matches.flatMap((prior) => {
      const h = hydrated.get(prior.chunk_id);
      if (
        !h ||
        !pages.has(h.page_id) ||
        prior.content_hash !== h.content_hash ||
        prior.chunk_content_hash !== h.chunk_content_hash
      )
        return [];
      const citations = prior.additional_citations.flatMap((c) => {
        const hit = hydrated.get(c.chunk_id);
        return hit && hit.page_id === h.page_id && hit.chunk_content_hash === h.chunk_content_hash
          ? [citation(hit)]
          : [];
      });
      return [{ h, prior, citations }];
    });
    const hits = new Map<string, MemoryHit>();
    const scored = (
      h: SearchHit,
      m: MemoryRecord,
      relevance: number,
      prior?: RankedSearchHit,
    ): MemoryHit => {
      const act = activation(m, at, this.halfLives);
      return {
        ...h,
        score: prior?.score ?? 0,
        retrieval: prior?.retrieval ?? null,
        additional_citations: [],
        memory: {
          memory_tier: m.memory_tier,
          trust_tier: m.trust_tier,
          epistemic_status: m.epistemic_status,
          importance: m.importance,
          confidence: m.confidence,
          occurred_at: m.occurred_at,
          valid_from: m.valid_from,
          valid_until: m.valid_until,
          superseded_by_page_id: m.superseded_by_page_id,
          access_count: m.access_count,
          last_accessed_at: m.last_accessed_at,
        },
        matched_via: prior ? 'retrieval' : 'supersedes',
        relevance,
        activation: act,
        memory_score: 0.65 * relevance + 0.2 * m.importance + 0.15 * act,
      };
    };
    const reranked = verified.some(({ prior }) => prior.retrieval.rerank_score !== null);
    const best = verified.reduce((max, { prior }) => Math.max(max, prior.score), 0);
    let rank = 0;
    for (const [i, { h, prior, citations }] of verified.entries()) {
      // Provider score scales differ. For reranked hits follow the final ranking, keeping
      // equal signals tied. Unreranked hybrid/lexical scores are nonnegative.
      const prev = verified[i - 1]?.prior;
      if (
        !prev ||
        prev.score !== prior.score ||
        prev.retrieval.rerank_score !== prior.retrieval.rerank_score
      )
        rank = i + 1;
      const found = hits.get(h.page_id);
      if (found) {
        found.additional_citations.push(citation(h), ...citations);
        continue;
      }
      const rel = reranked
        ? 12 / (11 + Math.max(rank, 1))
        : best > 0
          ? Math.max(0, Math.min(1, prior.score / best))
          : 0;
      const ranked = scored(h, pages.get(h.page_id)!, rel, prior);
      ranked.additional_citations = citations;
      hits.set(h.page_id, ranked);
    }
    const seedsByRelevance = [...hits.values()]
      .filter((h) => h.relevance > 0 && !isUntrustedPassage(h.memory.trust_tier, h))
      .sort(
        (a, b) =>
          b.relevance - a.relevance || b.score - a.score || a.page_id.localeCompare(b.page_id),
      );
    const activationScores = retrieval.ppr.spread(
      seedsByRelevance,
      memory,
      search.modality,
      historical,
    );
    const peak = activationScores[0]?.probability ?? 1;
    const extra = activationScores
      .filter((a) => !hits.has(a.page_id))
      .slice(0, Math.min(64, limit * 2 + 8));
    if (extra.length) {
      const ids = extra.map((a) => a.page_id);
      const records = new Map(
        this.store.memory.list({ ...memory, page_ids: ids }).map((m) => [m.page_id, m]),
      );
      for (const h of retrieval.representativeHits(ids, search)) {
        const record = records.get(h.page_id);
        if (!record) continue;
        const hit = scored(h, record, 0);
        hit.matched_via = 'ppr';
        hits.set(h.page_id, hit);
      }
    }
    for (const activated of activationScores) {
      const h = hits.get(activated.page_id);
      if (!h) continue;
      h.graph_activation = activated.probability;
      h.graph_hops = activated.hops;
      // Give graph-only pages a relevance signal; direct evidence remains dominant.
      const association = activated.probability / peak;
      const gain = (1 - h.relevance) * (h.matched_via === 'ppr' ? 0.65 : 0.15) * association;
      h.relevance += gain;
      h.memory_score += 0.65 * gain;
    }
    const ordered = [...hits.values()].sort(
      (a, b) =>
        b.memory_score - a.memory_score ||
        b.relevance - a.relevance ||
        a.page_id.localeCompare(b.page_id),
    );
    const ranked = ordered.slice(0, limit);
    // Preserve a supported multi-hop association in a broad result page even if lexical
    // duplicates occupy every slot. Narrow and exact single-result lookups keep their direct answer.
    const bridge = (h: MemoryHit) =>
      h.matched_via === 'ppr' &&
      (h.graph_hops ?? 0) >= 2 &&
      (h.graph_activation ?? 0) >= 0.05 * peak;
    if (limit >= 3 && ranked.length === limit && !ranked.some(bridge)) {
      const hidden = ordered.slice(limit).find(bridge);
      if (hidden) ranked[limit - 1] = hidden;
    }
    const seeds = ranked.map((h) => h.page_id);
    // Only if ordinary recall has no hits, try old terminology locally. Historical
    // passages are not supplied to a provider or presented as current memories.
    if (!history && !seeds.length) {
      const past = retrieval.lexical(
        { ...search, memory: { ...memory, include_history: true } },
        100,
      );
      seeds.push(...new Set(past.map((h) => h.page_id)));
    }
    const edges = history || !ranked.length ? retrieval.memoryLineage(seeds, memory) : [];
    const lineage = edges.slice(0, 256);
    if (lineage.length && ranked.length < limit) {
      const seen = new Set(ranked.map((h) => h.page_id));
      const related = [...new Set(lineage.flatMap((e) => [e.from_page_id, e.to_page_id]))].filter(
        (id) => !seen.has(id),
      );
      const records = new Map(
        this.store.memory.list({ ...memory, page_ids: related }).map((m) => [m.page_id, m]),
      );
      const ids = [...records.values()]
        .sort(
          (a, b) => b.valid_from.localeCompare(a.valid_from) || a.page_id.localeCompare(b.page_id),
        )
        .map((m) => m.page_id);
      for (const h of retrieval.representativeHits(ids, search)) {
        ranked.push(scored(h, records.get(h.page_id)!, 0));
        if (ranked.length >= limit) break;
      }
    }
    return {
      hits: ranked,
      lineage: history ? lineage : [],
      lineage_truncated: history && edges.length > 256,
    };
  }

  bootstrap(input: BootstrapInput = {}, consume?: ConsumeAlerts) {
    const budget = bounded(input.max_tokens ?? 2000, 32768);
    const at = this.now();
    return this.store.retrieval.withSnapshot(
      () => {
        const alerts = input.context_query && consume ? consume(budget) : [];
        const alertCost = alerts.length ? Buffer.byteLength(JSON.stringify(alerts)) : 0;
        const textBudget = budget - alertCost;
        const warnings = new Set<string>();
        const filter = {
          as_of_iso: new Date(at).toISOString(),
          ...(input.scope === undefined ? {} : { scope: input.scope }),
        };
        // Every emitted line consumes at least its tier prefix, even with an empty title or body.
        const core = this.store.memory.bootstrapCore(
          filter,
          Math.max(1, Math.ceil(textBudget / '[core ] '.length)),
        );
        const lines: string[] = [];
        let used = 0,
          includedCore = 0;
        const add = (
          m: Pick<MemoryRecord, 'scope' | 'title' | 'page_id' | 'memory_tier'>,
          share: number,
        ) => {
          const separator = lines.length ? 1 : 0;
          const left = textBudget - used - separator;
          const prefix = '[' + m.memory_tier + ' ' + m.page_id + '] ';
          if (Buffer.byteLength(prefix) + 4 > left) return false;
          const available = Math.min(left, Math.max(Buffer.byteLength(prefix) + 4, share));
          const title = m.title.replace(/\s+/gu, ' ').trim();
          const samples = this.store.retrieval
            .pageSamples(m.page_id, 3, { scope: m.scope })
            .map((s) => s.replace(/\s+/gu, ' ').trim())
            .filter((s) => s && s !== title);
          const allowance = available - Buffer.byteLength(prefix);
          const body = [title, ...new Set(samples)].filter(Boolean).join(' — ');
          let passage = clip(body, allowance);
          if (this.store.disclosure.untrustedBootstrap(m.page_id)) {
            const source = 'https://www.notion.so/' + m.page_id.replaceAll('-', '');
            // Clip the quoted body before escaping, preserving the closing tag even
            // for an input made entirely of XML metacharacters or non-BMP scalars.
            const points = [...passage];
            let lo = 0,
              hi = points.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if (
                Buffer.byteLength(untrustedEnvelope(points.slice(0, mid).join(''), source).text) <=
                allowance
              )
                lo = mid;
              else hi = mid - 1;
            }
            if (!lo) return false;
            const quoted = untrustedEnvelope(points.slice(0, lo).join(''), source);
            for (const warning of quoted.warnings) warnings.add(warning);
            passage = quoted.text;
          }
          const line = prefix + passage;
          lines.push(line);
          used += separator + Buffer.byteLength(line);
          return true;
        };
        for (const [i, m] of core.rows.entries()) {
          const share = Math.floor((textBudget - used) / (core.total - i)) - 1;
          if (!add(m, share)) break;
          includedCore++;
        }
        const remaining = textBudget - used - (lines.length ? 1 : 0);
        if (includedCore === core.total && remaining >= '[episodic ] '.length + 4) {
          const others = this.store.memory.bootstrapRecent(
            filter,
            Math.ceil(remaining / '[episodic ] '.length),
            this.halfLives,
          );
          for (const m of others) if (!add(m, 512)) break;
        }
        return {
          context: lines.join('\n'),
          tokens_used: used + alertCost,
          warnings: [...warnings],
          triggered_prospective_memories: alerts,
          token_accounting: 'utf8_bytes_upper_bound' as const,
          included_core: includedCore,
          omitted_core: core.total - includedCore,
          included_other: lines.length - includedCore,
        };
      },
      input.context_query && consume ? 'write' : 'read',
    );
  }

  private rememberAccess(hits: MemoryHit[]) {
    const at = new Date(this.now()).toISOString();
    for (const { page_id, scope } of hits) {
      const key = JSON.stringify([page_id, scope]),
        prior = this.pending.get(key);
      this.pending.set(key, {
        page_id,
        scope,
        count: (prior?.count ?? 0) + 1,
        at: prior && prior.at > at ? prior.at : at,
      });
    }
    if (!this.timer) this.schedule(0);
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      try {
        this.flush();
      } catch {
        this.retryMs = Math.min(this.retryMs * 2, 30000);
        this.schedule(this.retryMs);
      }
    }, delay).unref();
  }

  /** Stop the background timer and synchronously commit any returned-page reinforcement before closing SQLite. */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.size) return;
    this.store.memory.reinforce([...this.pending.values()]);
    this.pending.clear();
    this.retryMs = 100;
  }
}
