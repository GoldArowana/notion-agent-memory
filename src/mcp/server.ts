import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { KINDS, MODALITIES, NOTION_ID_PATTERN, TEXT_BLOCK_TYPES } from '../domain/types.js';
import type { KnowledgeService } from '../service/knowledge-service.js';
import { registerMemoryTools, type MemoryTools } from './memory-tools.js';

const id = z.string().regex(NOTION_ID_PATTERN);
const assetId = z.string().min(1);
const kind = z.enum(KINDS);
const modality = z.enum(MODALITIES);
const title = z.string().trim().min(1);
const tags = z.array(z.string().min(1));
const dateBoundary = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const block = z.union([
  z.strictObject({
    type: z.enum(TEXT_BLOCK_TYPES),
    text: z.string(),
  }),
  z.strictObject({
    type: z.literal('code'),
    text: z.string(),
    language: z.string().min(1).exactOptional(),
    caption: z.string().exactOptional(),
  }),
  z.strictObject({ type: modality, url: z.httpUrl(), caption: z.string().exactOptional() }),
]);
const fields = {
  scope: z.string().exactOptional(),
  kind: kind.exactOptional(),
  tags: tags.exactOptional(),
  markdown: z
    .string()
    .exactOptional()
    .describe('Extended Markdown body, without the page title. Supply markdown or blocks.'),
  blocks: z
    .array(block)
    .exactOptional()
    .describe('Native blocks in document order. Updates append these blocks.'),
};
const mutation = {
  operation_id: z
    .uuid()
    .describe(
      'A unique UUID for this mutation. Reuse it with exactly the same arguments when retrying.',
    ),
};
const target = {
  ...mutation,
  page_id: id,
  expected_last_edited_time: z.iso.datetime({ offset: true }).exactOptional(),
  expected_content_hash: z
    .string()
    .regex(/^[a-f\d]{64}$/i)
    .exactOptional(),
};

function response(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export function createMcpServer(
  service: KnowledgeService,
  enableWrites: boolean,
  memory?: MemoryTools,
): McpServer {
  const server = new McpServer({ name: 'notion-memory-mcp', version: '2.0.0' });
  server.registerTool(
    'kb_status',
    {
      description:
        'Show data sources, queue depths, graph, vault and embedding coverage, and configured AI capabilities.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => response(await service.status()),
  );
  server.registerTool(
    'kb_sync',
    {
      description:
        'Sync the registered sources, reconcile their active page inventory, or immediately refresh a page by ID.',
      inputSchema: z.strictObject({
        mode: z.enum(['incremental', 'tombstone_sweep', 'full']).exactOptional(),
        page_id: id.exactOptional(),
        data_source_id: id.exactOptional(),
        force_full: z.boolean().exactOptional().describe('Compatibility alias for mode=full.'),
      }),
    },
    async (input) => response(await service.sync(input)),
  );
  server.registerTool(
    'kb_get_asset',
    {
      description:
        'Read one indexed asset, its Notion block link, media metadata and current vault access URL. Supply exactly one ID.',
      inputSchema: z.strictObject({
        asset_id: assetId.exactOptional(),
        block_id: id.exactOptional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) => response(await service.getAsset(input)),
  );
  server.registerTool(
    'kb_mirror_assets',
    {
      description:
        'Mirror a specific asset, the media on one page, or pending mirror jobs across registered sources. Returns transfer and deduplication counts.',
      inputSchema: z.strictObject({
        asset_id: assetId.exactOptional(),
        page_id: id.exactOptional(),
      }),
      annotations: { destructiveHint: false },
    },
    async (input) => response(await service.mirrorAssets(input)),
  );
  server.registerTool(
    'kb_analyze_assets',
    {
      description:
        'Analyze a mirrored asset, one page, or due media jobs using the configured AI provider. Shared media reuse their extraction. Force requests may incur a new provider charge. Notion companion notes require write access.',
      inputSchema: z.strictObject({
        asset_id: assetId.exactOptional(),
        page_id: id.exactOptional(),
        force_reanalyze: z.boolean().exactOptional(),
        writeback_to_notion: z.boolean().exactOptional(),
      }),
      annotations: { destructiveHint: false },
    },
    async (input) => response(await service.analyzeAssets(input)),
  );
  server.registerTool(
    'kb_get_timeline_or_transcript',
    {
      description:
        'Read cached media summary, chapters, OCR and transcript segments by one asset or block ID. Request a time range in milliseconds or a PDF page starting at 1.',
      inputSchema: z.strictObject({
        asset_id: assetId.exactOptional(),
        block_id: id.exactOptional(),
        start_ms: z.number().int().nonnegative().exactOptional(),
        end_ms: z.number().int().nonnegative().exactOptional(),
        page_number: z.number().int().positive().exactOptional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) => response(await service.getTimeline(input)),
  );
  server.registerTool(
    'kb_get_neighbors',
    {
      description:
        'Find incoming and outgoing Notion relations and page mentions, with the citing block and snippet, up to two hops.',
      inputSchema: z.strictObject({
        page_id: id,
        depth: z.union([z.literal(1), z.literal(2)]).exactOptional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ page_id, depth }) => response(service.getNeighbors(page_id, depth)),
  );
  server.registerTool(
    'kb_index_embeddings',
    {
      description:
        'Index missing or changed chunks in the active embedding space. Optionally restrict work to a page or data source.',
      inputSchema: z.strictObject({
        page_id: id.exactOptional(),
        data_source_id: id.exactOptional(),
      }),
      annotations: { destructiveHint: false },
    },
    async (input) => response(await service.indexEmbeddings(input)),
  );
  server.registerTool(
    'kb_find_similar_or_conflicts',
    {
      description:
        'Review potential duplicates or conflicting notes for draft text or an existing page. Returns candidate evidence for human review.',
      inputSchema: z.strictObject({
        text: z.string().trim().min(1).exactOptional(),
        page_id: id.exactOptional(),
        data_source_id: id.exactOptional(),
        scope: z.string().exactOptional(),
        limit: z.number().int().min(1).max(30).exactOptional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) => response(await service.findSimilarOrConflicts(input)),
  );
  server.registerTool(
    'kb_search',
    {
      description:
        'Search pages, blocks and media with lexical, semantic or hybrid retrieval. Filter by source or edit date, and return exact citations with neighboring context.',
      inputSchema: z.strictObject({
        query: z.string().trim().min(1),
        mode: z.enum(['lexical', 'semantic', 'hybrid']).exactOptional(),
        data_source_id: id.exactOptional(),
        date_range: z
          .strictObject({ from: dateBoundary.exactOptional(), to: dateBoundary.exactOptional() })
          .exactOptional(),
        recency_boost: z.boolean().exactOptional(),
        rerank: z.boolean().exactOptional(),
        scope: z.string().exactOptional(),
        kind: kind.exactOptional(),
        tags: tags.exactOptional(),
        modality: modality.exactOptional(),
        limit: z.number().int().min(1).max(100).exactOptional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) => response(await service.search(input)),
  );
  server.registerTool(
    'kb_get_page',
    {
      description:
        'Read page metadata, display Markdown, editable body_markdown, block outline, and media assets.',
      inputSchema: z.strictObject({ page_id: id }),
      annotations: { readOnlyHint: true },
    },
    async ({ page_id }) => response(await service.getPage(page_id)),
  );

  if (enableWrites) {
    server.registerTool(
      'kb_ingest_media',
      {
        description:
          'Store media from one allowed local_path or HTTPS url. Attach it with a native caption when a durable public URL is available. An optional operation_id identifies retries.',
        inputSchema: z.strictObject({
          ...target,
          operation_id: mutation.operation_id.exactOptional(),
          modality,
          caption: z.string().exactOptional(),
          after_block_id: id.exactOptional(),
          local_path: z.string().min(1).exactOptional(),
          url: z.url({ protocol: /^https$/ }).exactOptional(),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async (input) => response(await service.ingestMedia(input)),
    );
    server.registerTool(
      'kb_create_page',
      {
        description:
          'Create a native Notion page. With dedup_check, return review candidates before creating a potentially duplicate page.',
        inputSchema: z.strictObject({
          ...mutation,
          title,
          ...fields,
          dedup_check: z.boolean().exactOptional(),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async (input) => response(await service.createPage(input)),
    );
    server.registerTool(
      'kb_update_page',
      {
        description:
          'Edit page properties, reconcile the full Markdown body, or append legacy blocks. For a body edit, modify body_markdown from kb_get_page, retaining protected media and read-only markers. An empty Markdown body clears editable content on pages without protected blocks. Supply a version from kb_get_page.',
        inputSchema: z.strictObject({ ...target, title: title.exactOptional(), ...fields }),
        annotations: { idempotentHint: true },
      },
      async (input) => response(await service.updatePage(input)),
    );
    server.registerTool(
      'kb_append_blocks',
      {
        description:
          'Append a Markdown fragment to a page, editable container, or the end of a heading section. Omit target_block_id to append at the page root. Use the page version from kb_search or kb_get_page.',
        inputSchema: z.strictObject({
          ...target,
          target_block_id: id.exactOptional(),
          markdown: z.string().min(1),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async (input) => response(await service.appendBlocks(input)),
    );
    server.registerTool(
      'kb_archive_page',
      {
        description: 'Move the page to the Notion trash. Supply a version from kb_get_page.',
        inputSchema: z.strictObject(target),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async (input) => response(await service.archivePage(input)),
    );
  }
  if (memory) registerMemoryTools(server, memory, enableWrites);
  return server;
}
