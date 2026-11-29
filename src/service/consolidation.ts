import { randomUUID } from 'node:crypto';
import type { MemoryModel, MemorySynthesis } from '../ai/memory-model.js';
import { canonicalHash, normalizeId } from '../domain/types.js';
import type { AstBlock, AstSpan } from '../notion/ast.js';
import { renderMarkdown } from '../notion/markdown-codec.js';
import {
  witness,
  StaleReflectionError,
  type FrozenReflection,
  type ReflectionEvidence,
  type ReflectionPlan,
} from '../storage/memory-consolidation-store.js';
import { tokenize } from '../storage/segmenter.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import type { MemoryLifecycle } from './memory-lifecycle.js';
import { untrustedEnvelope } from '../security/memory-trust.js';

export interface ConsolidateInput {
  scope?: string;
  since_iso?: string;
  dry_run?: boolean;
  operation_id?: string;
}

const sentences = new Intl.Segmenter('und', { granularity: 'sentence' });
const durable =
  /\b(?:prefer(?:ence|s|red)?|decid(?:ed|e)|decision|lesson|procedure|checklist|must|should|always|policy|workflow|agreed)\b|偏好|喜欢|决定|决议|约定|应当|应该|必须|教训|步骤|流程|复用|应先/iu;
const procedural =
  /\b(?:procedure|workflow|lesson|steps?|checklist|before|after|rollback)\b|流程|步骤|操作|回滚|之前|之后|教训/iu;

/** Offline reflection is extractive. A decision can stand alone; an unlabelled
 * statement needs independent repetition in two episodes. Keep the source wording. */
function extractive(evidence: ReflectionEvidence[]): MemorySynthesis | null {
  const statements = new Map<string, { text: string; pages: Set<string>; ids: Set<string> }>();
  for (const item of evidence) {
    for (const line of item.excerpt.split(/\r?\n/)) {
      for (const part of sentences.segment(line)) {
        const text = part.segment.trim();
        if (!text || text.length > 700) continue;
        const words = tokenize(text);
        if (words.length < 3) continue;
        const key = words.join(' ');
        const entry = statements.get(key) ?? {
          text,
          pages: new Set<string>(),
          ids: new Set<string>(),
        };
        entry.ids.add(item.chunk_id);
        entry.pages.add(item.page_id);
        statements.set(key, entry);
      }
    }
  }
  const candidates = [...statements.values()].filter(
    (s) => s.pages.size >= 2 || durable.test(s.text),
  );
  candidates.sort(
    (a, b) =>
      b.pages.size - a.pages.size ||
      Number(durable.test(b.text)) - Number(durable.test(a.text)) ||
      b.ids.size - a.ids.size ||
      a.text.localeCompare(b.text),
  );
  const best = candidates[0];
  if (!best) return null;
  return {
    title: Array.from(best.text).slice(0, 100).join(''),
    text: best.text,
    memory_tier: procedural.test(best.text) ? 'procedural' : 'semantic',
    evidence_ids: [...best.ids],
  };
}

function renderPlan(plan: ReflectionPlan) {
  const blocks: AstBlock[] = [
    { type: 'paragraph', children: [], rich_text: [{ type: 'text', text: plan.text }] },
    { type: 'heading_2', children: [], rich_text: [{ type: 'text', text: 'Episode evidence' }] },
  ];
  for (const item of plan.evidence) {
    const label = [
      item.chunk_kind,
      ...item.heading_path,
      ...(item.time_range
        ? [item.time_range + ' (' + item.start_ms + '–' + item.end_ms + ' ms)']
        : []),
      ...(item.page_number === null ? [] : ['p. ' + item.page_number]),
      ...(item.speaker ? [item.speaker] : []),
    ].join(' · ');
    const spans: AstSpan[] = [
      { type: 'mention', mention: { type: 'page', pageId: item.page_id }, text: item.title },
      { type: 'text', text: ' · ' },
      { type: 'text', text: label, href: item.url },
      { type: 'text', text: ' — ' + item.excerpt },
    ];
    blocks.push({ type: 'bulleted_list_item', rich_text: spans, children: [] });
  }
  // The codec quotes model text and source excerpts as literal rich text.
  // Only our locally reconstructed links and source mentions become active.
  return renderMarkdown(blocks);
}

function childId(operationId: string) {
  const hash = canonicalHash(['memory_consolidate', 'create', operationId]).slice(0, 32);
  return normalizeId(hash.slice(0, 12) + '8' + hash.slice(13, 16) + '9' + hash.slice(17));
}

export class Consolidation {
  constructor(
    private readonly store: SqliteStore,
    private readonly lifecycle: Pick<MemoryLifecycle, 'remember'>,
    private readonly model: Pick<MemoryModel, 'configured' | 'synthesize' | 'profile'>,
    private readonly enableWrites: boolean,
  ) {}

  private async select(
    scope: string | undefined,
    since: string | undefined,
    scheduled: boolean,
  ): Promise<FrozenReflection | null> {
    const data = this.store.consolidation;
    const scopes = data.scopes(scope, since);
    const afterScope = scheduled ? data.lastScheduledScope() : undefined;
    if (afterScope !== undefined) {
      const next = scopes.findIndex((s) => s > afterScope);
      if (next > 0) scopes.push(...scopes.splice(0, next));
    }
    let calls = 0;
    for (const selected of scopes)
      for (const { slot, candidates } of data.batches(selected, since)) {
        const witnesses = candidates.map(witness);
        const owner = scheduled ? randomUUID() : null;
        if (scheduled && this.model.configured && calls >= 4) return null;
        if (
          owner &&
          !data.beginScan(
            selected,
            slot,
            canonicalHash([this.model.profile ?? this.model.configured, witnesses]),
            owner,
          )
        )
          continue;
        calls++;
        const draft = this.model.configured
          ? await this.model.synthesize(
              candidates.map((x) => ({
                id: x.chunk_id,
                page_id: x.page_id,
                title:
                  x.trust_tier === 'external_untrusted'
                    ? untrustedEnvelope(x.title.slice(0, 240), x.page_id).text
                    : x.title.slice(0, 240),
                text:
                  x.trust_tier === 'external_untrusted'
                    ? untrustedEnvelope(x.excerpt, x.page_id).text
                    : x.excerpt,
                chunk_kind: x.chunk_kind,
              })),
            )
          : extractive(candidates);
        data.assertCurrent(witnesses);
        if (!draft) {
          if (owner) data.markAbstention(selected, slot, owner);
          continue;
        }
        const byId = new Map(candidates.map((e) => [e.chunk_id, e]));
        const evidence = draft.evidence_ids.map((id) => {
          const row = byId.get(id);
          if (!row) throw new Error('Unknown source in reflection');
          return row;
        });
        if (!evidence.length || new Set(draft.evidence_ids).size !== evidence.length)
          throw new Error('Invalid reflection evidence');
        const plan = {
          title: draft.title,
          text: draft.text,
          memory_tier: draft.memory_tier,
          evidence,
        };
        return { plan, witnesses };
      }
    return null;
  }

  consolidateMemories(input: ConsolidateInput = {}) {
    return this.run(input, false);
  }

  private async run(input: ConsolidateInput, scheduled: boolean) {
    const dryRun = input.dry_run ?? true;
    if (!dryRun && !this.enableWrites) throw new Error('Writes are disabled');
    if (!dryRun && !input.operation_id)
      throw new Error('An operation_id is required to commit a reflection');
    let since: string | undefined;
    if (input.since_iso !== undefined) {
      const ms = Date.parse(input.since_iso);
      if (!Number.isFinite(ms) || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(input.since_iso))
        throw new Error('since_iso must be an ISO timestamp with time zone');
      since = new Date(ms).toISOString();
    }
    const operationId =
      input.operation_id === undefined ? undefined : normalizeId(input.operation_id);
    const hash = canonicalHash({
      action: 'consolidate',
      scope: input.scope ?? null,
      since: since ?? null,
      scheduled,
    });
    const data = this.store.consolidation;
    try {
      let entry = !dryRun && operationId ? data.read(operationId, hash) : null;
      if (!entry) {
        const frozen = await this.select(input.scope, since, scheduled);
        if (dryRun && frozen) data.assertCurrent(frozen.witnesses);
        if (dryRun || (scheduled && !frozen))
          return {
            dry_run: dryRun,
            proposals: frozen ? [frozen.plan] : [],
            page_ids: [] as string[],
          };
        entry = data.reserve(operationId!, hash, frozen, scheduled);
      }
      const { frozen } = entry;
      const plan = frozen?.plan;
      let page = entry.pageId;
      if (frozen && plan && !page) {
        const receipt = await this.lifecycle.remember(
          {
            operation_id: childId(operationId!),
            resolution: 'create',
            scope: plan.evidence[0]!.scope,
            title: plan.title,
            text: renderPlan(plan),
            memory_tier: plan.memory_tier,
            epistemic_status: 'hypothesis',
          },
          () => data.assertBeforeWrite(operationId!, frozen.witnesses),
          data.assertCurrent(frozen.witnesses),
        );
        page = receipt.page_id;
        const target = page;
        data.complete(operationId!, frozen, target, () => {
          const citations = new Map<string, string[]>();
          for (const e of plan.evidence) {
            const at =
              e.start_ms === null
                ? e.page_number === null
                  ? ''
                  : ' · p. ' + e.page_number
                : ' · ' + e.start_ms + '–' + e.end_ms + ' ms';
            const entries = citations.get(e.page_id) ?? [];
            entries.push(e.url + at);
            citations.set(e.page_id, entries);
          }
          for (const [id, entries] of citations) {
            this.store.memory.link(target, id, 'derived_from_episode', entries.join('\n'));
          }
        });
      }
      return {
        dry_run: false,
        operation_id: operationId!,
        proposals: plan ? [plan] : [],
        page_ids: page ? [page] : [],
      };
    } catch (error) {
      if (!dryRun && operationId)
        data.retireIfUnsent(
          operationId,
          hash,
          childId(operationId),
          error instanceof StaleReflectionError,
        );
      throw error;
    }
  }

  async runScheduled() {
    if (!this.enableWrites) throw new Error('Writes are disabled');
    let failure: unknown;
    for (const id of this.store.consolidation.scheduledPending()) {
      try {
        return await this.run({ dry_run: false, operation_id: id }, true);
      } catch (error) {
        failure = error;
      }
    }
    const result = await this.run({ dry_run: false, operation_id: randomUUID() }, true);
    if (failure && !result.page_ids.length) throw failure;
    return result;
  }
}
