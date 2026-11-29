import { normalizeId, type PageFields, type SearchInput } from '../domain/types.js';
import { plainSpans, type AstBlock } from '../notion/ast.js';
import { parseMarkdown } from '../notion/markdown-codec.js';
import type { SearchHit } from '../storage/retrieval.js';
import { tokenize } from '../storage/segmenter.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

export interface GovernanceInput {
  text?: string;
  page_id?: string;
  scope?: string;
  data_source_id?: string;
  limit?: number;
}

type GovernanceHit = SearchHit & { retrieval?: { cosine: number | null } };
type Search = (input: SearchInput) => readonly GovernanceHit[] | Promise<readonly GovernanceHit[]>;

/** Use the visible draft text including captions and table cells, without serializing native URLs. */
export function draftText(fields: PageFields): string {
  const parts = [fields.title ?? ''];
  function visit(node: AstBlock) {
    if ('rich_text' in node) parts.push(plainSpans(node.rich_text));
    if ('caption' in node) parts.push(plainSpans(node.caption));
    if ('cells' in node) parts.push(...node.cells.map(plainSpans));
    if ('expression' in node) parts.push(node.expression);
    node.children.forEach(visit);
  }
  if (fields.markdown) parseMarkdown(fields.markdown).forEach(visit);
  for (const block of fields.blocks ?? []) {
    if ('text' in block) parts.push(block.text);
    if ('caption' in block && block.caption) parts.push(block.caption);
  }
  return parts.filter(Boolean).join('\n');
}

// Bound model calls and FTS terms for long drafts. Take passages throughout the
// draft so a title or introductory section does not dominate the comparison.
function passages(text: string) {
  const max = 900;
  if (text.length <= max) return [text];
  const count = Math.min(3, Math.ceil(text.length / max));
  return [
    ...new Set(
      Array.from({ length: count }, (_, i) => {
        const start = Math.round((i * (text.length - max)) / (count - 1));
        return text.slice(start, start + max).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
      }),
    ),
  ];
}

const sentenceSegmenter = new Intl.Segmenter('und', { granularity: 'sentence' });
// Only signal a possible contradiction when the surrounding statement matches
// exactly after masking the quantities or polarity. Expose both source quotes.
const numberToken = /(?<![A-Za-z0-9_])[+−-]?\d+(?:[.,]\d+)*(?![\d_])/gu;
const negation =
  /\b(?:not|never)\b|不(?=应|能|允许|会|启用|需要|支持|使用)|未(?=启用|开启|允许|完成)/giu;
function statement(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const quantities = [...normalized.matchAll(numberToken)].map((m) => m[0]);
  const negative = [...normalized.matchAll(negation)].length;
  const masked = tokenize(normalized.replace(numberToken, ' quantity ').replace(negation, ' '));
  return {
    text,
    words: new Set(tokenize(normalized)),
    quantities: quantities.join('|'),
    negative,
    skeleton: masked.length >= 3 ? masked.join(' ') : null,
  };
}
function sentences(text: string) {
  return text
    .split(/\r?\n/)
    .flatMap((line) => [...sentenceSegmenter.segment(line)].map((s) => statement(s.segment.trim())))
    .filter((s) => s.text);
}
function lexicalOverlap(a: Set<string>, b: Set<string>) {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return a.size + b.size > 0 ? (2 * shared) / (a.size + b.size) : 0;
}

export interface GovernanceMatch {
  page_id: string;
  block_id: string | null;
  chunk_id: string;
  title: string;
  url: string;
  page_number: number | null;
  start_ms: number | null;
  end_ms: number | null;
  signal: 'possible_conflict' | 'possible_duplicate' | 'overlap';
  semantic_similarity: number | null;
  lexical_overlap: number;
  evidence: { draft_excerpt: string; matched_excerpt: string; reason: string };
}

/** Advisory ranking, one citation per page. Provider cosine and token overlap
 * have their own scales; BM25/RRF rank values are never treated as probabilities. */
export async function findSimilarOrConflicts(
  input: GovernanceInput,
  store: SqliteStore,
  search: Search,
): Promise<GovernanceMatch[]> {
  if ((input.text !== undefined) === (input.page_id !== undefined))
    throw new Error('Provide exactly one draft text or page_id');
  const limit = input.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30)
    throw new Error('limit must be an integer from 1 to 30');
  const pageId = input.page_id !== undefined ? normalizeId(input.page_id) : undefined;
  const source = input.data_source_id !== undefined ? normalizeId(input.data_source_id) : undefined;
  const filters = {
    ...(source ? { data_source_id: source } : {}),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
  };
  const text = pageId
    ? store.retrieval.pageSamples(pageId, 8, filters).join('\n')
    : input.text!.trim();
  if (pageId && !text)
    throw new Error('Page has no searchable text in the active comparison scope');
  // Perception can replace a passage independently of the Notion page revision.
  const checkSource = () => {
    if (pageId && store.retrieval.pageSamples(pageId, 8, filters).join('\n') !== text)
      throw new Error('Source page changed during comparison; retry');
  };
  const queries = passages(text).filter((sample) => tokenize(sample).length > 0);
  if (!queries.length) throw new Error('A comparison needs searchable text');
  const matches = new Map<
    string,
    { match: GovernanceMatch; priority: number; chunkHash: string; pageHash: string }
  >();
  for (const query of queries) {
    checkSource();
    const units = sentences(query);
    const whole = new Set(tokenize(query));
    const hits = await search({
      query,
      limit: Math.min(100, Math.max(20, limit * 5)),
      rerank: false,
      ...filters,
    });
    for (const hit of hits) {
      if (hit.page_id === pageId) continue;
      const excerpt = hit.excerpt || hit.title;
      const words = new Set(tokenize(excerpt));
      let overlap = lexicalOverlap(whole, words);
      let draft = query,
        matched = excerpt,
        differs = false;
      if (hit.block_id !== null) {
        for (const candidate of sentences(excerpt)) {
          for (const unit of units) {
            if (
              unit.skeleton &&
              unit.skeleton === candidate.skeleton &&
              (unit.quantities !== candidate.quantities || unit.negative !== candidate.negative)
            ) {
              differs = true;
              draft = unit.text;
              matched = candidate.text;
              overlap = Math.max(overlap, lexicalOverlap(unit.words, candidate.words));
              break;
            }
            if (unit.words.size < 3 || candidate.words.size < 3) continue;
            const local = lexicalOverlap(unit.words, candidate.words);
            if (local > overlap) {
              overlap = local;
              draft = unit.text;
              matched = candidate.text;
            }
          }
          if (differs) break;
        }
      }
      const cosine = hit.retrieval?.cosine ?? null;
      if (!differs && overlap < 0.65 && (cosine === null || cosine < 0.82)) continue;
      const signal = differs
        ? 'possible_conflict'
        : overlap >= 0.8 || (cosine ?? 0) >= 0.94
          ? 'possible_duplicate'
          : 'overlap';
      const reason = differs
        ? 'Matching statement with different quantities or polarity'
        : overlap >= 0.65
          ? 'Substantial shared wording'
          : 'Nearby in embedding space';
      const priority = (differs ? 2 : 0) + Math.max(overlap, cosine ?? 0);
      const old = matches.get(hit.page_id);
      if (old && old.priority >= priority) continue;
      matches.set(hit.page_id, {
        priority,
        chunkHash: hit.chunk_content_hash,
        pageHash: hit.content_hash,
        match: {
          page_id: hit.page_id,
          block_id: hit.block_id,
          chunk_id: hit.chunk_id,
          title: hit.title,
          url: hit.url,
          page_number: hit.page_number,
          start_ms: hit.start_ms,
          end_ms: hit.end_ms,
          signal,
          semantic_similarity: cosine,
          lexical_overlap: overlap,
          evidence: {
            draft_excerpt: draft.slice(0, 400),
            matched_excerpt: matched.slice(0, 400),
            reason,
          },
        },
      });
    }
  }
  checkSource();
  const candidates = [...matches.values()];
  const current = new Map(
    store.retrieval
      .hydrate(
        candidates.map((c) => c.match.chunk_id),
        { query: '', ...filters },
      )
      .map((hit) => [hit.chunk_id, hit]),
  );
  return candidates
    .filter(({ match, chunkHash, pageHash }) => {
      const hit = current.get(match.chunk_id);
      return hit?.chunk_content_hash === chunkHash && hit.content_hash === pageHash;
    })
    .sort((a, b) => b.priority - a.priority || a.match.page_id.localeCompare(b.match.page_id))
    .slice(0, limit)
    .map((x) => x.match);
}
