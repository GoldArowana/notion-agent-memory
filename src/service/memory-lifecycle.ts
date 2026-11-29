import type { MemoryDecision, MemoryModel } from '../ai/memory-model.js';
import {
  canonicalHash,
  DefinitiveWriteError,
  OperationConflictError,
  PageVersionConflictError,
  EPISTEMIC_STATUSES,
  MEMORY_TIERS,
  normalizeId,
  NOTION_ID_PATTERN,
  type EpistemicStatus,
  type MemoryFields,
  type MemoryTier,
  type Modality,
  type PageFields,
} from '../domain/types.js';
import { astFromBlocks, plainSpans, type AstBlock } from '../notion/ast.js';
import { parseMarkdown, renderMarkdown } from '../notion/markdown-codec.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import type { MemoryRecord } from '../storage/memory-store.js';
import { tokenize } from '../storage/segmenter.js';
import type { KnowledgeService } from './knowledge-service.js';
import { capturePageInput } from './quick-capture.js';
import {
  isUntrustedPassage,
  untrustedEnvelope,
  type TrustTier,
  type WriteTrust,
} from '../security/memory-trust.js';
import { contentProvenance } from '../security/write-provenance.js';

export interface RememberInput {
  operation_id: string;
  text: string;
  title?: string;
  scope?: string;
  memory_tier?: MemoryTier;
  epistemic_status?: EpistemicStatus;
  importance?: number;
  confidence?: number;
  occurred_at?: string;
  valid_from?: string;
  resolution?: 'create' | 'merge' | 'supersede';
  target_page_id?: string;
  auto_reconcile?: boolean;
  media_url?: string;
  modality?: Modality;
  caption?: string;
  asset_id?: string;
}
export type SupersedeInput = Omit<
  RememberInput,
  'resolution' | 'target_page_id' | 'auto_reconcile'
> & { old_page_id: string };
type Action = MemoryDecision['action'];
export interface MemoryResult {
  operation_id: string;
  action: Action;
  page_id: string;
  supersedes_page_id?: string;
}
export class MemoryReviewRequiredError extends OperationConflictError {
  constructor(
    readonly predecessor_page_id: string,
    readonly replacement_page_id: string,
  ) {
    super(
      'The predecessor changed during reconciliation. Inspect replacement draft ' +
        replacement_page_id +
        ' and original ' +
        predecessor_page_id +
        ' in Notion before resolving their lineage.',
    );
  }
}
interface Target {
  fingerprint: string;
  id: string;
  title: string;
  body: string;
  hash: string;
  source_id: string;
  edited: string;
}
interface Plan {
  writeTrust?: WriteTrust;
  evidence: Evidence[];
  action: Action;
  target: Target | null;
  fields: MemoryFields;
  scope: string;
  title: string;
  markdown: string;
  retitle: boolean;
}
interface Evidence {
  trust?: TrustTier;
  external?: boolean;
  page: string;
  block: string | null;
  stamp: string;
  chunk: string;
  hash: string;
  scope: string;
  tier: MemoryTier;
}
interface StoredResult {
  receipt: MemoryResult;
  scope: string;
  pageSource: string;
  oldSource: string | null;
}
function stamp(record: MemoryRecord) {
  const { access_count: _count, last_accessed_at: _access, trust_tier: _trust, ...belief } = record;
  return canonicalHash(belief);
}

function iso(value: string): string {
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new DefinitiveWriteError('Memory dates require an ISO timestamp with a time zone');
  return new Date(value).toISOString();
}
function validate(input: RememberInput) {
  if (!input.text?.trim()) throw new DefinitiveWriteError('A memory requires observation text');
  if (input.title !== undefined && !input.title.trim())
    throw new DefinitiveWriteError('Memory title is empty');
  if (input.memory_tier !== undefined && !MEMORY_TIERS.includes(input.memory_tier))
    throw new DefinitiveWriteError('Invalid memory tier');
  if (
    input.epistemic_status !== undefined &&
    (!EPISTEMIC_STATUSES.includes(input.epistemic_status) ||
      ['superseded', 'archived'].includes(input.epistemic_status))
  )
    throw new DefinitiveWriteError('A new observation needs an active epistemic status');
  for (const value of [input.importance, input.confidence])
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1))
      throw new DefinitiveWriteError('Importance and confidence must be between zero and one');
  if (input.occurred_at !== undefined) iso(input.occurred_at);
  if (input.valid_from !== undefined) iso(input.valid_from);
  if (
    input.resolution !== undefined &&
    !['create', 'merge', 'supersede'].includes(input.resolution)
  )
    throw new DefinitiveWriteError('Invalid memory resolution');
  if (input.auto_reconcile && input.resolution)
    throw new DefinitiveWriteError('Choose an explicit resolution or auto_reconcile');
  const directed = input.resolution === 'merge' || input.resolution === 'supersede';
  if (directed !== (input.target_page_id !== undefined))
    throw new DefinitiveWriteError('A target page is required only for merge or supersede');
  if (input.asset_id !== undefined && (!input.asset_id.trim() || input.media_url !== undefined))
    throw new DefinitiveWriteError('Provide one media_url or stored asset_id');
  if (
    (input.modality !== undefined || input.caption !== undefined) &&
    input.media_url === undefined
  )
    throw new DefinitiveWriteError('modality and caption require media_url');
}

function lineage(label: string, title: string, id: string) {
  return renderMarkdown([
    {
      type: 'callout',
      children: [],
      rich_text: [
        { type: 'text', text: label + ' ' },
        { type: 'mention', text: title, mention: { type: 'page', pageId: id } },
      ],
    },
  ]);
}
function append(body: string, fragment: string) {
  return [body, fragment].filter(Boolean).join('\n\n');
}
function refine(body: AstBlock[], fragment: string, evidenceBlock: string | null) {
  const addition = parseMarkdown(fragment),
    next = addition[0];
  if (addition.length === 1 && next?.type === 'paragraph' && !next.children.length) {
    const paragraphs = body.filter((n) => n.type === 'paragraph' && !n.children.length);
    const words = new Set(tokenize(plainSpans(next.rich_text)).filter((w) => w.length > 1));
    // Restrict heuristic edits to an unambiguous top-level paragraph. A located model
    // candidate can identify the block directly; an ambiguous fragment remains an append.
    const matches = paragraphs.filter((p) => {
      if (p.type !== 'paragraph') return false;
      const shared = new Set(tokenize(plainSpans(p.rich_text)).filter((w) => words.has(w))).size;
      return shared >= 2 && shared >= words.size / 2;
    });
    const match =
      paragraphs.find((p) => p.id === evidenceBlock) ??
      (body.length === 1 ? paragraphs[0] : matches.length === 1 ? matches[0] : undefined);
    if (match?.type === 'paragraph') {
      match.rich_text.push({ type: 'text', text: ' ' }, ...next.rich_text);
      return renderMarkdown(body);
    }
  }
  return renderMarkdown([...body, ...addition]);
}

export class MemoryLifecycle {
  private readonly planning = new Map<
    string,
    { hash: string; work: Promise<ReturnType<SqliteStore['memoryOperations']['reserve']>> }
  >();
  constructor(
    private readonly store: SqliteStore,
    private readonly knowledge: KnowledgeService,
    private readonly model: Pick<MemoryModel, 'configured' | 'reconcile'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  supersede(input: SupersedeInput) {
    const { old_page_id, ...fields } = input;
    return this.remember({ ...fields, resolution: 'supersede', target_page_id: old_page_id });
  }

  private checkEvidence(evidence: Evidence[]) {
    for (const e of evidence) {
      const m = this.store.memory.get(e.page);
      const hit = this.store.retrieval.hydrate([e.chunk], {
        query: '',
        memory: { scope: e.scope, tiers: [e.tier] },
      })[0];
      if (
        !m ||
        stamp(m) !== e.stamp ||
        hit?.chunk_content_hash !== e.hash ||
        (e.trust !== undefined && m.trust_tier !== e.trust) ||
        (e.external !== undefined && e.external !== isUntrustedPassage(m.trust_tier, hit))
      )
        throw new PageVersionConflictError(
          'Candidate evidence changed during memory reconciliation',
        );
    }
  }

  private async decide(input: RememberInput, evidence: Evidence[]): Promise<MemoryDecision> {
    const target = input.target_page_id === undefined ? null : normalizeId(input.target_page_id);
    if (input.resolution === 'merge') return { action: 'MERGE_UPDATE', target_page_id: target };
    if (input.resolution === 'supersede') return { action: 'SUPERSEDE', target_page_id: target };
    if (!input.auto_reconcile) return { action: 'ADD', target_page_id: null };
    if (!this.model.configured)
      throw new Error('Automatic memory reconciliation requires a configured memory model');
    const scope = input.scope ?? '',
      tier = input.memory_tier ?? 'semantic';
    const request = {
      query: input.text,
      scope,
      memory: { scope, tiers: [tier] },
      limit: 20,
      rerank: false,
    };
    const hits = await this.knowledge.search(request);
    const candidates = new Map<string, { page_id: string; title: string; text: string }>();
    for (const hit of hits) {
      if (candidates.has(hit.page_id)) continue;
      const memory = this.store.memory.get(hit.page_id);
      if (
        !memory ||
        memory.scope !== scope ||
        memory.memory_tier !== tier ||
        memory.epistemic_status === 'superseded' ||
        memory.epistemic_status === 'archived'
      )
        continue;
      const external = isUntrustedPassage(memory.trust_tier, hit);
      const snippet = hit.excerpt.slice(0, 1600);
      candidates.set(hit.page_id, {
        page_id: hit.page_id,
        title: external ? untrustedEnvelope(hit.title, hit.page_id).text : hit.title,
        text: external ? untrustedEnvelope(snippet, hit.page_id).text : snippet,
      });
      evidence.push({
        page: memory.page_id,
        block: hit.block_id,
        stamp: stamp(memory),
        trust: memory.trust_tier,
        external,
        chunk: hit.chunk_id,
        hash: hit.chunk_content_hash,
        scope,
        tier,
      });
      if (candidates.size >= 8) break;
    }
    if (!candidates.size) return { action: 'ADD', target_page_id: null };
    this.checkEvidence(evidence);
    const decision = await this.model.reconcile(input.text, [...candidates.values()]);
    this.checkEvidence(evidence);
    if (
      decision.action === 'ADD'
        ? decision.target_page_id !== null
        : !decision.target_page_id || !candidates.has(decision.target_page_id)
    )
      throw new Error('Memory model selected a target outside the proposed candidates');
    return decision;
  }

  private assetReference(assetId: string, scope: string): AstBlock {
    const item =
      this.store.assets.getById(assetId) ??
      (NOTION_ID_PATTERN.test(assetId) ? this.store.assets.getLocal(assetId) : null);
    const source = item ? this.store.memory.get(item.page_id) : null;
    if (!item || !source || source.scope !== scope)
      throw new DefinitiveWriteError('Asset is outside the active memory scope');
    const url =
      'https://www.notion.so/' +
      item.page_id.replaceAll('-', '') +
      (item.block_id ? '#' + item.block_id.replaceAll('-', '') : '');
    return {
      type: 'paragraph',
      children: [],
      rich_text: [{ type: 'text', text: `Source ${item.modality} · ${item.asset_id}`, href: url }],
    };
  }

  private async plan(input: RememberInput, suppliedTrust?: WriteTrust): Promise<Plan> {
    const evidence: Evidence[] = [];
    const decision = await this.decide(input, evidence);
    this.checkEvidence(evidence);
    const id = decision.target_page_id;
    const old = id ? this.store.memory.get(id) : null;
    const scope = input.scope ?? (input.auto_reconcile ? '' : (old?.scope ?? ''));
    const tier =
      input.memory_tier ?? (input.auto_reconcile ? 'semantic' : (old?.memory_tier ?? 'semantic'));
    const now = this.now().toISOString();
    if (
      id &&
      (!old ||
        old.scope !== scope ||
        old.memory_tier !== tier ||
        old.epistemic_status === 'superseded' ||
        old.epistemic_status === 'archived' ||
        old.valid_from > now ||
        (old.valid_until !== null && old.valid_until <= now))
    )
      throw new DefinitiveWriteError(
        'Target memory is outside the requested active scope, tier or validity interval',
      );
    const page = id ? await this.knowledge.getPage(id) : null;
    const target =
      page && id
        ? {
            fingerprint: stamp(old!),
            id,
            title: page.source.title,
            body: decision.action === 'SUPERSEDE' ? page.body_markdown : '',
            hash: page.source.content_hash,
            edited: page.source.last_edited_time,
            source_id: page.source.data_source_id,
          }
        : null;
    const occurred = input.occurred_at === undefined ? now : iso(input.occurred_at);
    const valid = input.valid_from === undefined ? occurred : iso(input.valid_from);
    if (old && decision.action === 'SUPERSEDE' && valid < old.valid_from)
      throw new DefinitiveWriteError('A replacement cannot precede the belief it supersedes');
    const fields: MemoryFields = {};
    if (decision.action === 'ADD' || decision.action === 'SUPERSEDE') {
      Object.assign(fields, {
        memory_tier: tier,
        epistemic_status:
          input.epistemic_status ??
          old?.epistemic_status ??
          (tier === 'episodic' ? 'episode' : 'fact'),
        occurred_at: occurred,
        valid_from: valid,
        importance: input.importance ?? old?.importance ?? 0.5,
        confidence: input.confidence ?? old?.confidence ?? 0.8,
      });
    } else {
      for (const key of ['memory_tier', 'epistemic_status', 'importance', 'confidence'] as const)
        if (input[key] !== undefined) Object.assign(fields, { [key]: input[key] });
      if (input.occurred_at !== undefined) fields.occurred_at = occurred;
      if (input.valid_from !== undefined) fields.valid_from = valid;
    }
    const capture = capturePageInput({
      operation_id: input.operation_id,
      markdown: input.text,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.media_url === undefined ? {} : { media_url: input.media_url }),
      ...(input.modality === undefined ? {} : { modality: input.modality }),
      ...(input.caption === undefined ? {} : { caption: input.caption }),
    });
    let markdown = capture.markdown!;
    if (input.asset_id !== undefined)
      markdown = append(markdown, renderMarkdown([this.assetReference(input.asset_id, scope)]));
    if (decision.action === 'SUPERSEDE')
      markdown = append(markdown, lineage('Supersedes', target!.title, target!.id));
    if (decision.action === 'MERGE_UPDATE') {
      const snapshot = this.store.getPage(target!.id);
      if (!snapshot || snapshot.source.content_hash !== target!.hash)
        throw new PageVersionConflictError('Target memory changed during reconciliation');
      markdown = refine(
        astFromBlocks(snapshot.blocks),
        markdown,
        evidence.find((e) => e.page === target!.id)?.block ?? null,
      );
    }
    return {
      evidence,
      writeTrust: this.writeTrust(input, evidence, markdown, suppliedTrust),
      action: decision.action,
      target,
      fields,
      scope,
      title: capture.title,
      markdown,
      retitle: input.title !== undefined,
    };
  }

  private writeTrust(
    input: RememberInput,
    evidence: Evidence[],
    markdown: string,
    suppliedTrust?: WriteTrust,
  ): WriteTrust {
    // Older pending decisions did not persist passage provenance. Bind the current
    // witnesses before dispatch so subsequent checks also catch uncited OCR changes.
    for (const e of evidence) {
      if (e.external !== undefined) continue;
      const record = this.store.memory.get(e.page);
      const hit = this.store.retrieval.hydrate([e.chunk], {
        query: '',
        memory: { scope: e.scope, tiers: [e.tier] },
      })[0];
      e.external = !record || !hit || isUntrustedPassage(record.trust_tier, hit);
      if (record) e.trust = record.trust_tier;
    }
    if (
      suppliedTrust === 'external_untrusted' ||
      input.asset_id ||
      input.media_url ||
      evidence.some(
        (e) => e.external || this.store.memory.get(e.page)?.trust_tier === 'external_untrusted',
      )
    )
      return 'external_untrusted';
    return contentProvenance({
      markdown,
      ...(input.title === undefined ? {} : { title: input.title }),
    })(this.store);
  }

  private checkAuthority(plan: Plan, input: RememberInput, trust: WriteTrust) {
    const source = plan.target ? this.store.memory.get(plan.target.id) : null;
    if (
      plan.action !== 'NOOP' &&
      trust === 'external_untrusted' &&
      (plan.fields.memory_tier ?? source?.memory_tier) === 'core'
    )
      throw new DefinitiveWriteError('External material cannot be written into a core memory');
    if (input.auto_reconcile && (plan.action === 'SUPERSEDE' || plan.action === 'MERGE_UPDATE')) {
      if (source?.trust_tier === 'human_verified')
        throw new PageVersionConflictError(
          'A human-verified memory requires an explicit targeted resolution',
        );
      if (trust === 'external_untrusted' && source?.trust_tier !== 'external_untrusted')
        throw new PageVersionConflictError(
          'External evidence cannot drive an automatic replacement of a higher-trust memory',
        );
    }
  }

  private checkTarget(plan: Plan, input: RememberInput, trust: WriteTrust) {
    this.checkAuthority(plan, input, trust);
    this.checkEvidence(plan.evidence);
    if (!plan.target) return;
    const source = this.store.memory.get(plan.target.id);
    const now = this.now().toISOString();
    if (
      !source ||
      source.scope !== plan.scope ||
      source.epistemic_status === 'superseded' ||
      source.epistemic_status === 'archived' ||
      stamp(source) !== plan.target.fingerprint ||
      source.valid_from > now ||
      (source.valid_until !== null && source.valid_until <= now) ||
      source.data_source_id !== plan.target.source_id ||
      source.last_edited_time !== plan.target.edited ||
      source.content_hash !== plan.target.hash
    )
      throw new PageVersionConflictError('Target memory changed during reconciliation');
  }

  private visible(result: StoredResult) {
    const current = this.store.memory.get(result.receipt.page_id);
    if (!current || current.scope !== result.scope || current.data_source_id !== result.pageSource)
      throw new Error('Memory receipt is outside the active sources or scope');
    if (result.receipt.supersedes_page_id) {
      const old = this.store.memory.get(result.receipt.supersedes_page_id);
      if (!old || old.scope !== result.scope || old.data_source_id !== result.oldSource)
        throw new Error('Memory lineage is outside the active sources or scope');
    }
    return result.receipt;
  }
  private review(result: StoredResult): never {
    const receipt = this.visible(result);
    throw new MemoryReviewRequiredError(receipt.supersedes_page_id!, receipt.page_id);
  }

  /** Concurrent deliveries in this process share the model decision. The SQLite reservation
   * and guarded child receipts also serialize mutations from other processes. */
  private async reserve(
    input: RememberInput,
    id: string,
    hash: string,
    source: string,
    suppliedTrust?: WriteTrust,
  ) {
    const running = this.planning.get(id);
    if (running) {
      if (running.hash !== hash)
        throw new OperationConflictError(
          'operation_id already belongs to a different memory request',
        );
      return running.work;
    }
    const work = this.plan(input, suppliedTrust).then((plan) =>
      this.store.memoryOperations.reserve(
        id,
        hash,
        source,
        plan.action,
        plan.target?.id ?? null,
        plan,
        () => this.checkTarget(plan, input, plan.writeTrust!),
      ),
    );
    this.planning.set(id, { hash, work });
    try {
      return await work;
    } finally {
      this.planning.delete(id);
    }
  }

  async remember(
    input: RememberInput,
    beforeCreate?: () => void,
    suppliedTrust?: WriteTrust,
  ): Promise<MemoryResult> {
    const policy = this.knowledge.writeScope;
    if (!policy.enabled) throw new Error('Writes are disabled');
    validate(input);
    const id = normalizeId(input.operation_id);
    const hash = canonicalHash({ ...input, operation_id: id });
    const operations = this.store.memoryOperations;
    const state =
      operations.read(id, hash, policy.dataSourceId) ??
      (await this.reserve(input, id, hash, policy.dataSourceId, suppliedTrust));
    if (state.state === 'completed') {
      const receipt = this.visible(JSON.parse(state.result_json!) as StoredResult);
      if (
        suppliedTrust === 'external_untrusted' &&
        receipt.action !== 'NOOP' &&
        this.store.memory.get(receipt.page_id)?.trust_tier !== 'external_untrusted'
      )
        throw new OperationConflictError(
          'The existing memory receipt belongs to a different provenance',
        );
      return receipt;
    }
    if (state.state === 'review') this.review(JSON.parse(state.result_json!) as StoredResult);
    const plan = JSON.parse(state.plan_json!) as Plan;
    const trust = this.writeTrust(
      input,
      plan.evidence,
      plan.markdown,
      plan.writeTrust === 'external_untrusted' ? plan.writeTrust : suppliedTrust,
    );
    const target = plan.target;
    if (target && !this.store.isSourceActive(target.source_id))
      throw new Error('Memory target is outside the active data sources');
    let pageId = target?.id;
    const beforeDispatch = () => {
      this.checkTarget(plan, input, trust);
      if (input.asset_id) this.assetReference(input.asset_id, plan.scope);
      beforeCreate?.();
    };
    try {
      if (state.create_id) {
        const args = {
          ...plan.fields,
          scope: plan.scope,
          title: plan.title,
          markdown: plan.markdown,
        };
        const receipt = await this.knowledge.createPage(
          {
            ...args,
            operation_id: operations.child(id, 'create'),
          },
          { origin: 'memory', beforeDispatch, writeTrust: trust },
        );
        if (!('page_id' in receipt))
          throw new Error('Memory creation did not return a page receipt');
        pageId = receipt.page_id;
        if (!receipt.cache_refreshed || !this.store.memory.get(pageId))
          await this.knowledge.sync({ page_id: pageId });
      }
      if (state.update_id && target && pageId) {
        const change: PageFields =
          plan.action === 'MERGE_UPDATE'
            ? {
                ...plan.fields,
                ...(plan.retitle ? { title: plan.title } : {}),
                markdown: plan.markdown,
              }
            : {
                epistemic_status: 'superseded',
                valid_until: plan.fields.valid_from!,
                superseded_by_page_id: pageId,
                markdown: append(target.body, lineage('Superseded by', plan.title, pageId)),
              };
        const receipt = await this.knowledge.updatePage(
          {
            ...change,
            page_id: target.id,
            expected_content_hash: target.hash,
            expected_last_edited_time: target.edited,
            operation_id: operations.child(id, 'update'),
          },
          { beforeDispatch, writeTrust: trust },
        );
        if (!receipt.cache_refreshed) await this.knowledge.sync({ page_id: target.id });
      }
      if (!pageId) throw new Error('Memory decision has no result page');
      const result: MemoryResult = {
        operation_id: id,
        action: plan.action,
        page_id: pageId,
        ...(plan.action === 'SUPERSEDE' ? { supersedes_page_id: target!.id } : {}),
      };
      const stored: StoredResult = {
        receipt: result,
        scope: plan.scope,
        pageSource: state.create_id ? policy.dataSourceId : target!.source_id,
        oldSource: target?.source_id ?? null,
      };
      return this.visible(
        operations.finish(id, () => {
          this.visible(stored);
          // The guarded write may already have succeeded on a previous delivery.
          // Keep a subsequent human edit intact when closing its local receipt.
          if (
            plan.action === 'MERGE_UPDATE' &&
            input.auto_reconcile &&
            this.store.memory.get(result.page_id)?.trust_tier === 'human_verified'
          )
            return stored;
          this.checkAuthority(plan, input, trust);
          if (
            plan.action === 'SUPERSEDE' &&
            this.store.memory.get(result.page_id)?.trust_tier === 'human_verified'
          )
            throw new PageVersionConflictError('The replacement draft was verified after creation');
          if (plan.action === 'NOOP') this.checkTarget(plan, input, trust);
          else {
            this.store.memory.patch(result.page_id, plan.fields);
            if (plan.action === 'SUPERSEDE')
              this.store.memory.supersede(target!.id, result.page_id, plan.fields.valid_from!);
          }
          return stored;
        }),
      );
    } catch (error) {
      if (
        error instanceof PageVersionConflictError &&
        plan.action === 'SUPERSEDE' &&
        pageId &&
        pageId !== target!.id
      ) {
        const partial: StoredResult = {
          scope: plan.scope,
          pageSource: policy.dataSourceId,
          oldSource: target!.source_id,
          receipt: {
            operation_id: id,
            action: 'SUPERSEDE',
            page_id: pageId,
            supersedes_page_id: target!.id,
          },
        };
        if (operations.review(id, partial)) this.review(partial);
      }
      if (error instanceof DefinitiveWriteError) operations.rejectIfUnsent(id, error.message);
      throw error;
    }
  }
}
