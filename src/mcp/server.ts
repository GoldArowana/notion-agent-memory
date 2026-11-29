import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { KINDS, MODALITIES, NOTION_ID_PATTERN, TEXT_BLOCK_TYPES } from '../domain/types.js';
import type { KnowledgeService } from '../service/knowledge-service.js';

const id = z.string().regex(NOTION_ID_PATTERN);
const kind = z.enum(KINDS);
const modality = z.enum(MODALITIES);
const title = z.string().trim().min(1);
const tags = z.array(z.string().min(1));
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

export function createMcpServer(service: KnowledgeService, enableWrites: boolean): McpServer {
  const server = new McpServer({ name: 'notion-memory-mcp', version: '2.0.0' });
  server.registerTool(
    'kb_status',
    {
      description:
        'Show the bound Notion data source, local index counts, pending media, and sync watermark.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => response(await service.status()),
  );
  server.registerTool(
    'kb_sync',
    {
      description:
        'Refresh the local index. Set force_full to reconcile all pages, including removals.',
      inputSchema: z.strictObject({ force_full: z.boolean().exactOptional() }),
    },
    async (input) => response(await service.sync(input)),
  );
  server.registerTool(
    'kb_search',
    {
      description:
        'Find indexed pages and blocks by text, captions, and transcripts. Results include exact Notion links.',
      inputSchema: z.strictObject({
        query: z.string().trim().min(1),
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
      description: 'Read indexed page metadata, Markdown, block outline, and media assets.',
      inputSchema: z.strictObject({ page_id: id }),
      annotations: { readOnlyHint: true },
    },
    async ({ page_id }) => response(await service.getPage(page_id)),
  );

  if (enableWrites) {
    server.registerTool(
      'kb_create_page',
      {
        description: 'Create a native Notion page with human-readable properties and blocks.',
        inputSchema: z.strictObject({ ...mutation, title, ...fields }),
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async (input) => response(await service.createPage(input)),
    );
    server.registerTool(
      'kb_update_page',
      {
        description:
          'Update selected native properties and append blocks. Supply a version from kb_get_page.',
        inputSchema: z.strictObject({ ...target, title: title.exactOptional(), ...fields }),
        annotations: { idempotentHint: true },
      },
      async (input) => response(await service.updatePage(input)),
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
  return server;
}
