import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  EPISTEMIC_STATUSES,
  MEMORY_TIERS,
  MODALITIES,
  NOTION_ID_PATTERN,
} from '../domain/types.js';
import { externalEmbedUrl } from '../service/media-ingestion.js';

const id = z.string().regex(NOTION_ID_PATTERN);
const operationId = z.uuid().describe('Reuse the same UUID and arguments for a retry.');
const instant = z.iso.datetime({ offset: true });
const weight = z.number().min(0).max(1);
const scope = z.string().exactOptional();
const tier = z.enum(MEMORY_TIERS);
const modality = z.enum(MODALITIES);

export const bootstrapInput = z.strictObject({
  scope,
  max_tokens: z.number().int().min(1).max(32_768).exactOptional(),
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
});

const observation = {
  operation_id: operationId,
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

export const rememberInput = z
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
  supersede(input: z.infer<typeof supersedeInput>): unknown;
  consolidateMemories(input: z.infer<typeof consolidateInput>): unknown;
}

export function registerMemoryTools(server: McpServer, memory: MemoryTools, writes: boolean) {
  const response = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  });
  server.registerTool(
    'memory_bootstrap',
    {
      description:
        'Load active core memories and recent salient context for a session. The default budget is 2000 tokens.',
      inputSchema: bootstrapInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => response(await memory.bootstrap(input)),
  );
  server.registerTool(
    'memory_recall',
    {
      description:
        'Recall currently valid memories with citations and salience scores. Request a point in time or include history to inspect lineage. Reinforcement updates local counters by default.',
      inputSchema: recallInput,
      annotations: { destructiveHint: false },
    },
    async (input) => response(await memory.recall(input)),
  );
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
  if (!writes) return;
  server.registerTool(
    'memory_remember',
    {
      description:
        'Record an observation. Supply an explicit resolution and target for a merge or supersession; auto_reconcile requests a model decision.',
      inputSchema: rememberInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async (input) => response(await memory.remember(input)),
  );
  server.registerTool(
    'memory_supersede',
    {
      description:
        'Replace an outdated memory with new evidence and retain its history and source link.',
      inputSchema: supersedeInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async (input) => response(await memory.supersede(input)),
  );
}
