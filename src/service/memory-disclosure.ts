import { MemoryInputError } from '../domain/types.js';
import type { MemoryHit } from '../search/memory-ranking.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import type { DisclosureRow, DisclosureStore } from '../storage/disclosure-store.js';
import type { ConsumeAlerts, TriggeredAlert } from './prospective-memory.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';

export type DetailLevel = 'l0' | 'l1' | 'l2' | 'auto_budget';
type Level = Exclude<DetailLevel, 'auto_budget'>;
type Lineage = { from_page_id: string; to_page_id: string; edge_type: 'supersedes' };
type Ranked = { hits: MemoryHit[]; lineage: Lineage[]; lineage_truncated: boolean };
const explicitFullLimit = 1024 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function shorten(text: string, max: number) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '');
  return cut + '…';
}

function display(
  hit: MemoryHit,
  level: Level,
  rows: Map<string, DisclosureRow>,
  compact: boolean,
  full?: { body: string; external: boolean },
  needsExpansion = false,
  includeCompactScores = false,
) {
  const row = rows.get(hit.chunk_id);
  if (!row || (level === 'l2' && !full)) return null;
  const warnings = new Set<string>();
  const tier = row.external_media || full?.external ? 'external_untrusted' : row.trust_tier;
  function protect(value: string, url: string, external: boolean) {
    if (!external) return value;
    const safe = untrustedEnvelope(value, url);
    for (const warning of safe.warnings) warnings.add(warning);
    return safe.text;
  }
  const text = (value: string) => protect(value, hit.url, tier === 'external_untrusted');
  const excerpt = text(
    level === 'l0' ? row.l0_abstract : level === 'l1' ? row.l1_overview : full!.body,
  );
  const head = {
    page_id: hit.page_id,
    chunk_id: hit.chunk_id,
    detail_level: level,
    trust_tier: tier,
    excerpt,
    ...(needsExpansion
      ? {
          requested_detail_level: 'l2' as const,
          has_more: true,
          expand: hit.block_id === null ? { page_id: hit.page_id } : { chunk_ids: [hit.chunk_id] },
        }
      : {}),
  };
  if (compact || level === 'l0')
    return {
      ...head,
      ...(includeCompactScores ? { memory_score: hit.memory_score } : {}),
      ...(hit.block_id === null ? {} : { block_id: hit.block_id }),
      ...(hit.asset_id === null ? {} : { asset_id: hit.asset_id }),
      ...(hit.start_ms === null ? {} : { start_ms: hit.start_ms, end_ms: hit.end_ms }),
      ...(hit.page_number === null ? {} : { page_number: hit.page_number }),
      matched_via: hit.matched_via,
      ...(hit.graph_hops === undefined ? {} : { graph_hops: hit.graph_hops }),
      warnings: [...warnings],
    };
  const citations = hit.additional_citations.slice(0, 8).flatMap((c) => {
    const details = rows.get(c.chunk_id);
    if (!details) return [];
    const external = details.trust_tier === 'external_untrusted' || !!details.external_media;
    const safe = (v: string) => protect(shorten(v, 100), c.url, external);
    return [
      {
        ...c,
        speaker: c.speaker === null ? null : safe(c.speaker),
        heading_path: c.heading_path.slice(-4).map(safe),
        context_before: null,
        context_after: null,
      },
    ];
  });
  return {
    ...hit,
    ...head,
    title: text(shorten(hit.title, 140)),
    scope: text(shorten(hit.scope, 100)),
    tags: hit.tags.slice(0, 6).map((tag) => text(shorten(tag, 48))),
    heading_path: hit.heading_path.slice(-4).map((heading) => text(shorten(heading, 100))),
    block_type:
      hit.block_type === null
        ? null
        : /^[a-z][a-z0-9_]{0,50}$/.test(hit.block_type)
          ? hit.block_type
          : text(shorten(hit.block_type, 64)),
    speaker: hit.speaker === null ? null : text(shorten(hit.speaker, 100)),
    context_before: null,
    context_after: null,
    additional_citations: citations,
    citations_truncated: hit.additional_citations.length > citations.length,
    warnings: [...warnings],
  };
}

/** Charge the complete serialized result, including expanding counters at decimal boundaries. */
function measure(result: { tokens_used: number }) {
  result.tokens_used = 0;
  for (;;) {
    const size = bytes(result);
    if (size === result.tokens_used) return size;
    result.tokens_used = size;
  }
}

/** Used inside the final ranking snapshot. A prospective one-shot is consumed only
 * after reserving enough of this response to carry the complete alert. */
export function packRecall(
  ranked: Ranked,
  store: DisclosureStore,
  input: { detail_level?: DetailLevel; max_tokens?: number; include_compact_scores?: boolean },
  consume?: ConsumeAlerts,
) {
  const level = input.detail_level ?? 'l1';
  if (!['l0', 'l1', 'l2', 'auto_budget'].includes(level))
    throw new Error('Invalid recall detail level');
  const budget = input.max_tokens ?? (level === 'auto_budget' ? 2000 : undefined);
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 1 || budget > 32768))
    throw new Error('max_tokens must be from 1 to 32768');
  const ids = ranked.hits.flatMap((h) => [
    h.chunk_id,
    ...(budget !== undefined || level === 'l0'
      ? []
      : h.additional_citations.slice(0, 8).map((c) => c.chunk_id)),
  ]);
  const rows = store.rows([...new Set(ids)]);
  const result = {
    hits: [] as NonNullable<ReturnType<typeof display>>[],
    lineage: [] as Lineage[],
    lineage_truncated: ranked.lineage_truncated,
    triggered_prospective_memories: [] as TriggeredAlert[],
    omitted_hits: ranked.hits.length,
    tokens_used: 0,
    token_accounting: 'utf8_bytes_upper_bound' as const,
  };
  const fits = () => budget === undefined || measure(result) <= budget;
  if (!fits())
    throw new MemoryInputError(
      `max_tokens is too small for the empty recall response. Provide at least ${result.tokens_used}.`,
    );
  // Alerts take priority over excerpts. Counts/false flags reserve their longest
  // possible encoding, so a one-shot will still fit after adding or omitting hits.
  if (consume) {
    const allowance =
      budget === undefined
        ? undefined
        : Math.max(0, budget - bytes({ ...result, tokens_used: budget }) + 2);
    result.triggered_prospective_memories = consume(allowance);
  }
  let remainingFull = budget ?? explicitFullLimit;
  function viewOf(h: MemoryHit, detail: Level, needsExpansion = false) {
    if (detail !== 'l2')
      return display(
        h,
        detail,
        rows,
        budget !== undefined,
        undefined,
        needsExpansion,
        input.include_compact_scores,
      );
    if (!rows.has(h.chunk_id)) return null;
    const body = store.full(h, remainingFull, renderMemoryMarkdown);
    if (body === null) return null;
    return display(
      h,
      detail,
      rows,
      budget !== undefined,
      {
        body,
        external: h.block_id === null && store.untrustedBootstrap(h.page_id),
      },
      needsExpansion,
      input.include_compact_scores,
    );
  }
  const included: MemoryHit[] = [];
  for (const h of ranked.hits) {
    const choices: Level[] =
      level === 'auto_budget' ? ['l0'] : level === 'l2' ? ['l2', 'l1', 'l0'] : [level];
    for (const detail of choices) {
      const view = viewOf(h, detail, level === 'l2' && detail !== 'l2');
      if (!view) continue;
      result.hits.push(view);
      result.omitted_hits--;
      if (fits()) {
        included.push(h);
        if (detail === 'l2') remainingFull -= Buffer.byteLength(view.excerpt);
        break;
      }
      result.hits.pop();
      result.omitted_hits++;
    }
  }
  // Preserve coverage before spending surplus bytes on detail. Only the three
  // highest ranked results may consume full text in automatic mode.
  if (level === 'auto_budget') {
    for (const [i, h] of included.entries()) {
      const original = result.hits[i]!;
      for (const detail of (i < 3 ? ['l2', 'l1'] : ['l1']) as Level[]) {
        const upgraded = viewOf(h, detail);
        if (!upgraded) continue;
        result.hits[i] = upgraded;
        if (fits()) {
          if (detail === 'l2') remainingFull -= Buffer.byteLength(upgraded.excerpt);
          break;
        }
        result.hits[i] = original;
      }
    }
  }
  const shown = new Set(result.hits.map((h) => h.page_id));
  for (const edge of ranked.lineage) {
    if (budget !== undefined && (!shown.has(edge.from_page_id) || !shown.has(edge.to_page_id))) {
      result.lineage_truncated = true;
      continue;
    }
    result.lineage.push(edge);
    if (!fits()) {
      result.lineage.pop();
      result.lineage_truncated = true;
      break;
    }
  }
  if (measure(result) > (budget ?? Infinity)) throw new Error('Recall response exceeds max_tokens');
  return result;
}
