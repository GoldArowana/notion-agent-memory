import { randomUUID } from 'node:crypto';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Toolset } from '../config.js';
import {
  EPISTEMIC_STATUSES,
  MEMORY_TIERS,
  MODALITIES,
  NOTION_ID_PATTERN,
} from '../domain/types.js';
import { externalEmbedUrl } from '../service/media-ingestion.js';

const id = z.string().regex(NOTION_ID_PATTERN);
const operationId = z.uuid().describe('Reuse the same UUID and arguments for a retry.');
export const optionalOperationId = operationId
  .exactOptional()
  .describe(
    'Omit for a new operation. To retry, supply the receipt UUID and the original arguments.',
  );

export async function runMcpMutation<T extends { operation_id?: string }, R>(
  input: T,
  dispatch: (args: T & { operation_id: string }) => R,
) {
  const operation_id = input.operation_id ?? randomUUID();
  try {
    return await dispatch({ ...input, operation_id });
  } catch (error) {
    if (input.operation_id !== undefined) throw error;
    // The service may already have dispatched the write. Keep its retry key visible.
    const message = error instanceof Error ? error.message : 'Mutation failed';
    throw new Error(message + ' (operation_id: ' + operation_id + ')', { cause: error });
  }
}

const instant = z.iso.datetime({ offset: true });
const weight = z.number().min(0).max(1);
const scope = z.string().exactOptional();
const tier = z.enum(MEMORY_TIERS);
const modality = z.enum(MODALITIES);
const maxTokens = z.number().int().min(1).max(32_768).exactOptional();
const contextQuery = z.string().trim().min(1).max(2048).exactOptional();

export const bootstrapInput = z.strictObject({
  scope,
  max_tokens: maxTokens,
  context_query: contextQuery,
  include_global_core: z.boolean().exactOptional(),
  sync_if_stale: z.boolean().exactOptional(),
});

export const recallInput = z.strictObject({
  query: z.string().trim().min(1),
  scope,
  tiers: z.array(tier).min(1).exactOptional(),
  modality: modality.exactOptional(),
  limit: z.number().int().min(1).max(100).exactOptional(),
  as_of_iso: instant.exactOptional(),
  include_superseded: z.boolean().exactOptional(),
  include_history: z.boolean().exactOptional(),
  reinforce: z.boolean().exactOptional(),
  context_query: contextQuery,
  detail_level: z.enum(['l0', 'l1', 'l2', 'auto_budget']).exactOptional(),
  max_tokens: maxTokens,
});

const offset = z.number().int().min(0).max(2_147_483_647).exactOptional();
const expandInput = z
  .strictObject({
    page_id: id.exactOptional(),
    chunk_ids: z
      .array(z.string().min(1).max(512))
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length, 'Use distinct chunk IDs')
      .exactOptional(),
    scope,
    as_of_iso: instant.exactOptional(),
    include_history: z.boolean().exactOptional(),
    include_visual_base64: z.boolean().exactOptional(),
    offset,
    text_offset: offset,
    limit: z.number().int().min(1).max(16).exactOptional(),
  })
  .refine(
    (input) => input.page_id !== undefined || input.chunk_ids !== undefined,
    'Provide a page ID or one or more chunk IDs',
  );

const armInput = z
  .strictObject({
    operation_id: optionalOperationId,
    page_id: id.exactOptional(),
    scope,
    trigger_kind: z.enum(['semantic_context', 'time_window']),
    condition_text: z.string().trim().min(1).max(2048).exactOptional(),
    trigger_after_iso: instant.exactOptional(),
    action_payload: z
      .json()
      .refine(
        (value) => Buffer.byteLength(JSON.stringify(value)) <= 4096,
        'The reminder payload must fit in 4096 UTF-8 bytes',
      ),
    similarity_threshold: weight.exactOptional(),
    max_fires: z.number().int().min(0).max(1_000_000).exactOptional(),
  })
  .refine(
    (input) =>
      input.trigger_kind === 'semantic_context'
        ? input.condition_text !== undefined
        : input.trigger_after_iso !== undefined,
    'A context trigger needs condition_text and a time trigger needs trigger_after_iso',
  );

const observation = {
  operation_id: optionalOperationId,
  text: z
    .string()
    .min(1)
    .refine((text) => !!text.trim(), 'Provide nonempty observation text'),
  title: z.string().trim().min(1).exactOptional(),
  scope,
  memory_tier: tier.exactOptional(),
  epistemic_status: z.enum(EPISTEMIC_STATUSES).exclude(['superseded', 'archived']).exactOptional(),
  importance: weight.exactOptional(),
  confidence: weight.exactOptional(),
  occurred_at: instant.exactOptional(),
  valid_from: instant.exactOptional(),
  asset_id: z.string().min(1).exactOptional(),
  media_url: z
    .url({ protocol: /^https$/ })
    .refine(
      (url) => URL.canParse(url) && !!externalEmbedUrl(url),
      'Provide a persistent HTTPS media URL without credentials',
    )
    .exactOptional(),
  modality: modality.exactOptional(),
  caption: z.string().exactOptional(),
};

function validMedia(input: {
  asset_id?: string;
  media_url?: string;
  modality?: string;
  caption?: string;
}) {
  return input.media_url !== undefined
    ? input.asset_id === undefined
    : input.modality === undefined && input.caption === undefined;
}
const mediaMessage =
  'Provide either media_url with optional modality and caption or an existing asset_id';

const mcpRememberInput = z
  .strictObject({
    ...observation,
    auto_reconcile: z.boolean().exactOptional(),
    resolution: z.enum(['create', 'merge', 'supersede']).exactOptional(),
    target_page_id: id.exactOptional(),
  })
  .refine(validMedia, mediaMessage)
  .refine(
    (input) =>
      (input.resolution === 'merge' || input.resolution === 'supersede') ===
        (input.target_page_id !== undefined) && !(input.resolution && input.auto_reconcile),
    'Merge and supersede require target_page_id. Choose caller-directed resolution or auto_reconcile.',
  );

// HTTP callers must supply their own retry key, including on the first delivery.
export const rememberInput = mcpRememberInput.safeExtend({ operation_id: operationId });

const supersedeInput = z
  .strictObject({ ...observation, old_page_id: id })
  .refine(validMedia, mediaMessage);
const consolidateInput = z
  .strictObject({
    scope,
    since_iso: instant.exactOptional(),
    dry_run: z.boolean().exactOptional(),
    operation_id: operationId.exactOptional(),
  })
  .refine(
    (input) => input.dry_run !== false || !!input.operation_id,
    'Commit requires a stable operation_id',
  );

export interface MemoryTools {
  bootstrap(input: z.infer<typeof bootstrapInput>): unknown;
  recall(input: z.infer<typeof recallInput>): unknown;
  remember(input: z.infer<typeof rememberInput>): unknown;
  supersede(input: z.infer<typeof supersedeInput> & { operation_id: string }): unknown;
  consolidateMemories(input: z.infer<typeof consolidateInput>): unknown;
  expand(input: z.infer<typeof expandInput>): CallToolResult | Promise<CallToolResult>;
  armTrigger(input: z.infer<typeof armInput> & { operation_id: string }): unknown;
}

export function registerMemoryTools(
  server: McpServer,
  memory: MemoryTools,
  writes: boolean,
  toolset: Toolset = 'full',
) {
  const response = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  });
  server.registerTool(
    'memory_bootstrap',
    {
      description:
        'Load core and recent memories in 2000 tokens by default. Use include_global_core to layer user preferences over a project, sync_if_stale to refresh stale data, and context_query to check and consume applicable reminders.',
      inputSchema: bootstrapInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await memory.bootstrap(input)),
  );
  server.registerTool(
    'memory_recall',
    {
      description:
        'Recall valid memories with citations and salience scores. L0 returns brief headers, L1 (default) returns overviews, L2 returns full detail, and auto_budget mixes levels within max_tokens. Request history to inspect lineage. Current context_query checks applicable reminders. Reinforcement updates local counters by default.',
      inputSchema: recallInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await memory.recall(input)),
  );
  server.registerTool(
    'memory_expand',
    {
      description:
        'Read full memory content by page or chunk ID. Pass include_visual_base64 to receive available vault images or video keyframes as native MCP image blocks. Optional offsets page through long results.',
      inputSchema: expandInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => memory.expand(input),
  );
  if (toolset === 'full')
    server.registerTool(
      'memory_consolidate',
      {
        description: writes
          ? 'Preview episodic evidence and proposed semantic or procedural memories. To commit, send dry_run=false and an operation UUID.'
          : 'Preview episodic evidence and proposed memories in read-only mode.',
        inputSchema: consolidateInput,
        annotations: writes ? { destructiveHint: false } : { readOnlyHint: true },
      },
      async (input) => {
        if (!writes && input.dry_run === false) throw new Error('Memory writes are disabled');
        return response(await memory.consolidateMemories(input));
      },
    );
  if (!writes || toolset === 'minimal') return;
  server.registerTool(
    'memory_arm_trigger',
    {
      description:
        'Create a visible reminder for a future time or matching context. max_fires defaults to one. Zero permits recurring alerts. Matching recall or bootstrap returns the payload to the caller.',
      inputSchema: armInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.armTrigger(args))),
  );
  server.registerTool(
    'memory_remember',
    {
      description:
        'Record an observation. Supply an explicit resolution and target for a merge or supersession; auto_reconcile requests a model decision.',
      inputSchema: mcpRememberInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.remember(args))),
  );
  server.registerTool(
    'memory_supersede',
    {
      description:
        'Replace an outdated memory with new evidence and retain its history and source link.',
      inputSchema: supersedeInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.supersede(args))),
  );
}
