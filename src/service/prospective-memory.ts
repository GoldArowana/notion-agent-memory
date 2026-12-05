import type { RetrievalProvider } from '../ai/embeddings.js';
import { canonicalHash, DefinitiveWriteError, normalizeId } from '../domain/types.js';
import { renderMarkdown } from '../notion/markdown-codec.js';
import { encodeVector, normalizeVector } from '../search/vector-store.js';
import {
  controlMarker,
  type TriggerKind,
  type TriggeredAlert,
} from '../storage/prospective-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import type { MemoryLifecycle } from './memory-lifecycle.js';

export type { TriggeredAlert };
export type ConsumeAlerts = (maxBytes?: number) => TriggeredAlert[];
export interface ArmTriggerInput {
  operation_id: string;
  page_id?: string;
  scope?: string;
  trigger_kind: TriggerKind;
  condition_text?: string;
  similarity_threshold?: number;
  trigger_after_iso?: string;
  action_payload: unknown;
  max_fires?: number;
}
interface TriggerContext {
  context_query?: string;
  scope?: string;
  as_of_iso?: string;
  include_history?: boolean;
  include_superseded?: boolean;
}
type Provider = Pick<
  RetrievalProvider,
  'embeddingModel' | 'embeddingProfile' | 'embeddingDimensions' | 'embed'
>;

function clean(input: ArmTriggerInput) {
  const id = normalizeId(input.operation_id);
  const kind = input.trigger_kind;
  const condition = input.condition_text?.trim() ?? '';
  if (
    !['time_window', 'semantic_context'].includes(kind) ||
    (kind === 'semantic_context' && !condition) ||
    condition.length > 2048
  )
    throw new DefinitiveWriteError(
      'A semantic reminder requires a nonempty condition of at most 2048 characters',
    );
  const threshold = input.similarity_threshold ?? 0.78;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new DefinitiveWriteError('Invalid reminder similarity threshold');
  const count = input.max_fires ?? 1;
  if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000)
    throw new DefinitiveWriteError('Invalid reminder firing limit');
  let after: string | null = null;
  if (input.trigger_after_iso !== undefined) {
    const when = Date.parse(input.trigger_after_iso);
    const day = input.trigger_after_iso.slice(0, 10);
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(
        input.trigger_after_iso,
      ) ||
      !Number.isFinite(when) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day
    )
      throw new DefinitiveWriteError('A reminder date requires an ISO timestamp with timezone');
    after = new Date(when).toISOString();
  }
  if (kind === 'time_window' && !after)
    throw new DefinitiveWriteError('A timed reminder needs trigger_after_iso');
  let action: string;
  try {
    // Canonicalize object order so reordered keys replay the same visible Notion page.
    action = JSON.stringify(input.action_payload, (_key, value: unknown) => {
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        Array.isArray(value)
      )
        return value;
      if (typeof value !== 'object') throw new Error();
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    });
    if (!action || Buffer.byteLength(action) > 4096) throw new Error();
  } catch {
    throw new DefinitiveWriteError(
      'A reminder action must be a JSON value of at most 4096 UTF-8 bytes',
    );
  }
  return {
    id,
    anchor: input.page_id === undefined ? null : normalizeId(input.page_id),
    kind,
    condition,
    threshold,
    count,
    after,
    action,
  };
}

export class ProspectiveMemory {
  constructor(
    private readonly store: Pick<SqliteStore, 'memory' | 'prospective'>,
    private readonly lifecycle: Pick<MemoryLifecycle, 'remember'> | null,
    private readonly provider: Provider,
    private readonly enableWrites: boolean,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private get profile(): string | null {
    return this.provider.embeddingModel
      ? (this.provider.embeddingProfile ??
          canonicalHash([this.provider.embeddingModel, this.provider.embeddingDimensions]))
      : null;
  }
  private async embed(text: string): Promise<Float32Array | null> {
    try {
      const [v] = await this.provider.embed([text]);
      if (
        !v ||
        (this.provider.embeddingDimensions !== null &&
          v.length !== this.provider.embeddingDimensions)
      )
        return null;
      return normalizeVector(v);
    } catch {
      return null;
    } // Lexical matching and due times continue through an encoder outage.
  }

  async arm(input: ArmTriggerInput) {
    if (!this.enableWrites || !this.lifecycle)
      throw new DefinitiveWriteError('Arming a reminder requires write access');
    const rule = clean(input);
    const hash = canonicalHash({ ...rule, scope: input.scope ?? null });
    const scope =
      input.scope ?? (rule.anchor ? this.store.memory.get(rule.anchor)?.scope : undefined) ?? '';
    const trusted = (page: string, control = false) => {
      const row = this.store.memory.list(
        {
          scope,
          page_ids: [page],
          as_of_iso: this.now().toISOString(),
        },
        control ? 'include-trigger-controls' : undefined,
      )[0];
      if (!row || !['agent_inferred', 'human_authored', 'human_verified'].includes(row.trust_tier))
        throw new DefinitiveWriteError(
          'Reminder requires a trusted, currently valid page in this scope',
        );
      return row;
    };
    const guard = () => {
      if (rule.anchor) trusted(rule.anchor);
    };
    // Reserve before the remote create: a crash cannot expose a pending control as ordinary memory.
    const child = normalizeId(canonicalHash(['prospective-control', rule.id]).slice(0, 32));
    const existing = this.store.prospective.reserve(rule.id, hash, scope, child, guard);
    if (existing) {
      guard();
      trusted(existing.control_page_id, true);
      return { operation_id: rule.id, ...existing };
    }
    const profile = this.profile;
    const vector = profile && rule.condition ? await this.embed(rule.condition) : null;
    guard();
    const title = rule.kind === 'time_window' ? 'Timed reminder' : 'Context reminder';
    const callout = [
      controlMarker + rule.id + '.',
      title + '.',
      rule.condition ? 'Condition: ' + JSON.stringify(rule.condition) + '.' : '',
      rule.after ? 'Not before ' + rule.after + '.' : '',
      rule.condition ? 'Similarity threshold ' + rule.threshold + '.' : '',
      rule.anchor ? 'Source page ' + rule.anchor + '.' : '',
      'Maximum fires: ' + (rule.count || 'recurring') + '.',
      'Action: ' + rule.action + '.',
      'Move this reminder page to Trash and sync to cancel.',
    ]
      .filter(Boolean)
      .join(' ');
    const text = renderMarkdown([
      { type: 'callout', rich_text: [{ type: 'text', text: callout }], children: [] },
    ]);
    // A separate namespace and the complete canonical request in the child's body protect
    // retries between the remote confirmation and the local arm transaction.
    const receipt = await this.lifecycle.remember(
      { operation_id: child, resolution: 'create', title, text, scope, memory_tier: 'procedural' },
      guard,
    );
    const control = receipt.page_id;
    const page = rule.anchor ?? control;
    const stored = this.store.prospective.insert(
      {
        trigger_id: rule.id,
        request_hash: hash,
        page_id: page,
        control_page_id: control,
        scope,
        control_hash: trusted(control, true).content_hash,
        trigger_kind: rule.kind,
        condition_text: rule.condition,
        vector: vector && this.profile === profile ? encodeVector(vector) : null,
        embedding_profile: vector && this.profile === profile ? profile : null,
        similarity_threshold: rule.threshold,
        trigger_after_iso: rule.after,
        action_json: rule.action,
        max_fires: rule.count,
      },
      () => {
        guard();
        trusted(control, true);
        if (!this.store.prospective.controlMatches(control, callout))
          throw new DefinitiveWriteError('Reminder control changed before it was armed');
      },
    );
    return { operation_id: rule.id, ...stored };
  }

  /** May await the encoder. The returned closure reads current authorization, ranks and
   * consumes only delivered alerts in the final response transaction. No external actions run. */
  async prepare(input: TriggerContext): Promise<ConsumeAlerts> {
    const query = input.context_query?.trim();
    if (!query || input.as_of_iso || input.include_history || input.include_superseded)
      return () => [];
    if (query.length > 2048)
      throw new DefinitiveWriteError('Reminder context exceeds 2048 characters');
    const scope = input.scope ?? '',
      profile = this.profile;
    const vector =
      profile && this.store.prospective.needsQueryVector(scope, this.now().toISOString(), profile)
        ? await this.embed(query)
        : null;
    let consumed = false;
    return (maxBytes = 65536) => {
      if (consumed || !(maxBytes > 2)) return [];
      const alerts = this.store.prospective.consume(
        scope,
        this.now().toISOString(),
        query,
        vector,
        vector && this.profile === profile ? profile : null,
        maxBytes,
      );
      consumed = true;
      return alerts;
    };
  }
}
