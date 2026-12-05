import type { BootstrapEntry, MemoryRanking, RecallInput } from '../search/memory-ranking.js';
import type { TrustTier } from '../security/memory-trust.js';
import type { ProspectiveMemory, TriggeredAlert } from './prospective-memory.js';

export interface ContextBriefInput {
  scope?: string;
  query?: string;
  context_query?: string;
  max_tokens?: number;
  include_global_core?: boolean;
  as_of_iso?: string;
  reinforce?: boolean;
  /** Used by the profile resource to return only user preferences and profile facts. */
  core_only?: boolean;
}

type BootstrapResult = Pick<
  ReturnType<MemoryRanking['bootstrapEntries']>,
  'entries' | 'omitted_core' | 'warnings' | 'triggered_prospective_memories'
>;
export interface ContextBriefSource {
  bootstrapEntries(
    ...args: Parameters<MemoryRanking['bootstrapEntries']>
  ): BootstrapResult | Promise<BootstrapResult>;
  recall(input: RecallInput): { hits: ContextRecallHit[] } | Promise<{ hits: ContextRecallHit[] }>;
  selectContext?: MemoryRanking['selectContext'];
  reinforce?: MemoryRanking['reinforce'];
  prepareAlerts?: ProspectiveMemory['prepare'];
  warnings?: readonly string[];
}

interface ContextCitation {
  page_id: string;
  chunk_id: string;
  block_id: string | null;
  url: string;
}
export interface ContextRecallHit {
  page_id: string;
  chunk_id: string;
  block_id?: string | null;
  url?: string;
  additional_citations?: ContextCitation[];
  memory_score?: number;
  excerpt: string;
  trust_tier: TrustTier;
  warnings: string[];
}
interface RecalledEntry {
  page_id: string;
  summary: string;
  trust_tier: TrustTier;
  citations: ContextCitation[];
}

export interface ContextBrief {
  scope: string;
  global_core: BootstrapEntry[];
  project_core: BootstrapEntry[];
  recent_context: BootstrapEntry[];
  recalled_hits: RecalledEntry[];
  triggered_prospective_memories: TriggeredAlert[];
  warnings: string[];
  stats: {
    tokens_used: number;
    max_tokens: number;
    included_core: number;
    omitted_core: number;
    included_other: number;
    recalled_count: number;
  };
}

export type CompileContext = (input: ContextBriefInput) => ContextBrief | Promise<ContextBrief>;
const title = '# User & Project Memory Context';
const reminderHeading = '## Active Reminders';
const globalScope = (scope: string) => scope === '' || scope === 'global';
const oneLine = (value: string) => value.replace(/\s+/gu, ' ').trim();

export function contextReminderBudget(maxTokens: number): number {
  return Math.max(0, maxTokens - Buffer.byteLength(title + '\n\n' + reminderHeading + '\n'));
}

/** Keep the provenance tag, escaped XML entities and Unicode scalars whole at a byte boundary. */
function fitSummary(value: string, capacity: number, share: number): string | undefined {
  if (capacity <= 0) return;
  const bytes = Buffer.byteLength(value);
  if (bytes <= Math.min(capacity, share)) return value;
  const envelope =
    /^(<untrusted_external_memory source="[^"]*">)([\s\S]*)(<\/untrusted_external_memory>)$/u.exec(
      value,
    );
  const open = envelope?.[1] ?? '',
    close = envelope?.[3] ?? '';
  // Give protected core entries the same excerpt allowance as plain entries.
  const budget = Math.min(capacity, share + Buffer.byteLength(open + close));
  if (bytes <= budget) return value;
  const body = envelope?.[2] ?? value;
  let remaining = budget - Buffer.byteLength(open + close + '…');
  let end = 0;
  for (const point of body) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    end += point.length;
  }
  let prefix = body.slice(0, end);
  if (envelope) prefix = prefix.replace(/&[^;]*$/u, '');
  if (prefix) return open + prefix + '…' + close;
}

/** Reserve complete headings, anchors and reminder payloads; only memory excerpts may be shortened. */
function layout(brief: ContextBrief, rankedCore?: BootstrapEntry[]) {
  const budget = brief.stats.max_tokens;
  const heading = Buffer.byteLength(title) <= budget ? title : '';
  let remaining = budget - Buffer.byteLength(heading);
  const names = {
    global_core: '## User Core Profile',
    project_core: '## Project Core (' + oneLine(brief.scope) + ')',
    triggered_prospective_memories: reminderHeading,
    recalled_hits: '## Relevant Decisions & Procedures',
    recent_context: '## Recent Working Context',
    warnings: '## Warnings',
  };
  type Section = keyof typeof names;
  const sections = new Map<Section, string[]>();
  const overhead = (section: Section, prefix: string) =>
    Buffer.byteLength(prefix) + (sections.has(section) ? 1 : 3 + Buffer.byteLength(names[section]));
  function add(section: Section, prefix: string, body: string, share = Infinity, whole = false) {
    if (!heading) return;
    const lines = sections.get(section);
    const cost = overhead(section, prefix);
    const capacity = remaining - cost;
    if (whole && Buffer.byteLength(body) > capacity) return;
    const fitted = whole ? body : fitSummary(body, capacity, share);
    if (fitted === undefined) return;
    const line = prefix + fitted;
    if (lines) lines.push(line);
    else sections.set(section, [line]);
    remaining -= cost + Buffer.byteLength(fitted);
    return fitted;
  }
  const selected: ContextBrief = {
    ...brief,
    global_core: [],
    project_core: [],
    recalled_hits: [],
    recent_context: [],
    triggered_prospective_memories: [],
    stats: { ...brief.stats },
  };
  const anchor = (id: string) => '- [' + id + '] ';
  for (const alert of brief.triggered_prospective_memories) {
    if (
      add(
        'triggered_prospective_memories',
        anchor(alert.page_id),
        JSON.stringify(alert.action_payload),
        Infinity,
        true,
      ) !== undefined
    )
      selected.triggered_prospective_memories.push(alert);
  }
  for (const warning of brief.warnings) add('warnings', '- ', oneLine(warning), Infinity, true);

  const cores = rankedCore ?? [...brief.global_core, ...brief.project_core];
  // Leave some room for a task-specific match when both profile and search have long excerpts.
  const recallReserve = rankedCore && brief.recalled_hits.length ? Math.floor(remaining / 3) : 0;
  for (const [i, entry] of cores.entries()) {
    const section = globalScope(entry.scope) ? 'global_core' : 'project_core';
    const prefix = anchor(entry.page_id);
    const share = rankedCore
      ? Math.max(
          4,
          Math.floor((remaining - recallReserve) / (cores.length - i)) - overhead(section, prefix),
        )
      : Infinity;
    const summary = add(section, prefix, entry.summary, share);
    if (summary !== undefined) selected[section].push({ ...entry, summary });
  }
  for (const hit of brief.recalled_hits) {
    const summary = add('recalled_hits', anchor(hit.page_id), oneLine(hit.summary));
    if (summary !== undefined) selected.recalled_hits.push({ ...hit, summary });
  }
  const recalledPages = new Set(selected.recalled_hits.map((hit) => hit.page_id));
  for (const entry of brief.recent_context) {
    if (recalledPages.has(entry.page_id)) continue;
    const global =
      !globalScope(brief.scope) && globalScope(entry.scope) ? '(global procedure) ' : '';
    const summary = add('recent_context', anchor(entry.page_id) + global, entry.summary);
    if (summary !== undefined) selected.recent_context.push({ ...entry, summary });
  }
  const { stats } = selected;
  stats.tokens_used = budget - remaining;
  stats.included_core = selected.global_core.length + selected.project_core.length;
  stats.omitted_core += cores.length - stats.included_core;
  stats.included_other = selected.recent_context.length;
  stats.recalled_count = selected.recalled_hits.length;
  const markdown = [
    heading,
    ...Object.entries(names).flatMap(([key, name]) => {
      const lines = sections.get(key as Section);
      return lines ? [name + '\n' + lines.join('\n')] : [];
    }),
  ].join('\n\n');
  return { brief: selected, markdown };
}

function cite(hit: ContextRecallHit): ContextCitation[] {
  const { page_id, chunk_id } = hit;
  const block_id = hit.block_id ?? null;
  const url =
    hit.url ??
    'https://www.notion.so/' +
      page_id.replaceAll('-', '') +
      (block_id ? '#' + block_id.replaceAll('-', '') : '');
  return [
    { page_id, chunk_id, block_id, url },
    ...(hit.additional_citations ?? []).map(({ page_id, chunk_id, block_id, url }) => ({
      page_id,
      chunk_id,
      block_id,
      url,
    })),
  ];
}

export async function compileContextBrief(
  source: ContextBriefSource,
  input: ContextBriefInput = {},
): Promise<ContextBrief> {
  const max = input.max_tokens ?? 2000;
  if (!Number.isSafeInteger(max) || max < 1 || max > 32768)
    throw new Error('max_tokens must be from 1 to 32768');
  const scope = input.scope || 'global';
  const time = input.as_of_iso === undefined ? {} : { as_of_iso: input.as_of_iso };
  const query = input.query?.trim();
  const contextQuery = input.context_query?.trim();
  const queries =
    query && !input.core_only
      ? (globalScope(scope) ? ['', 'global'] : [scope]).map((scope) => ({
          query,
          scope,
          ...time,
          reinforce: false,
          detail_level: 'l1' as const,
          limit: 5,
        }))
      : [];
  const bootstrapInput = {
    ...time,
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    max_tokens: max,
    include_global_core: input.include_global_core ?? true,
    core_only: input.core_only ?? false,
    ...(contextQuery && !input.core_only && !input.as_of_iso
      ? { context_query: contextQuery }
      : {}),
  };
  // An emitted reminder line is shorter than its JSON receipt. Reserve the Markdown
  // headings before consuming one-shots inside bootstrap's visibility transaction.
  const alertBudget = contextReminderBudget(max);
  const alerts =
    bootstrapInput.context_query && alertBudget > 0 && source.prepareAlerts
      ? Promise.resolve(source.prepareAlerts(bootstrapInput)).then(
          (consume) => () => consume(alertBudget),
        )
      : undefined;
  // SQLite rehydrates candidate chunks and reads their current trust, validity and
  // scope alongside bootstrap selection. Older adapters expose separate reads;
  // request their evidence after asynchronous bootstrap and reminder preparation.
  const { bootstrap, results } =
    queries.length && source.selectContext
      ? await source.selectContext(bootstrapInput, queries, alerts)
      : {
          bootstrap: await source.bootstrapEntries(bootstrapInput, await alerts),
          results: await Promise.all(queries.map((query) => source.recall(query))),
        };
  const accessScopes = new Map<string, string>();
  let hits: ContextRecallHit[] = results.flatMap((result, index) => {
    for (const hit of result.hits) accessScopes.set(hit.page_id, queries[index]!.scope);
    return result.hits;
  });
  if (results.length > 1) {
    hits.sort(
      (a, b) => (b.memory_score ?? 0) - (a.memory_score ?? 0) || a.page_id.localeCompare(b.page_id),
    );
    hits = hits.slice(0, 5);
  }
  const core = bootstrap.entries.filter((e) => e.memory_tier === 'core');
  const compiled = layout(
    {
      scope,
      global_core: [],
      project_core: [],
      recent_context: bootstrap.entries.filter((e) => e.memory_tier !== 'core'),
      recalled_hits: hits.map((h) => ({
        page_id: h.page_id,
        summary: h.excerpt,
        trust_tier: h.trust_tier,
        citations: cite(h),
      })),
      triggered_prospective_memories: bootstrap.triggered_prospective_memories,
      warnings: [
        ...new Set([
          ...(source.warnings ?? []),
          ...bootstrap.warnings,
          ...hits.flatMap((h) => h.warnings),
        ]),
      ],
      stats: {
        tokens_used: 0,
        max_tokens: max,
        included_core: 0,
        omitted_core: bootstrap.omitted_core,
        included_other: 0,
        recalled_count: 0,
      },
    },
    core,
  ).brief;
  if (input.reinforce && compiled.recalled_hits.length) {
    source.reinforce?.(
      compiled.recalled_hits.map(({ page_id }) => ({
        page_id,
        scope: accessScopes.get(page_id)!,
      })),
    );
  }
  return compiled;
}

export function formatContextMarkdown(brief: ContextBrief): string {
  return layout(brief).markdown;
}

export function formatContextXml(brief: ContextBrief): string {
  // CDATA preserves the literal provenance envelopes and their existing escaping for XML consumers.
  const xmlChars = (s: string) =>
    s.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');
  const scope = xmlChars(brief.scope)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const markdown = xmlChars(formatContextMarkdown(brief)).replaceAll(']]>', ']]]]><![CDATA[>');
  return (
    '<notion_agent_memory scope="' + scope + '"><![CDATA[' + markdown + ']]></notion_agent_memory>'
  );
}

export function formatClaudeHookJson(brief: ContextBrief | string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: typeof brief === 'string' ? brief : formatContextMarkdown(brief),
    },
  });
}
