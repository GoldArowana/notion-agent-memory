import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { MemoryError, checkSignal, digest, inputSchema, normalizedId } from '../domain/model.js';
import { rawContainer, decodeRawContainer, rawContainerEncoding } from './raw-container.js';
import { compareMarkdown, prepareMarkdown } from './markdown-equivalence.js';
import type {
  Memory,
  MemoryInput,
  SnapshotSource,
  WriteRequest,
  WriteResult,
  WriteSource,
  SnapshotDiagnostics,
  QuarantinedMemory,
} from '../domain/model.js';

const parentSchema = z.object({
  type: z.string(),
  page_id: z.string().optional(),
  database_id: z.string().optional(),
  data_source_id: z.string().optional(),
});
const pageSchema = z.object({
  object: z.literal('page'),
  id: z.string(),
  last_edited_time: z.string(),
  in_trash: z.boolean(),
  is_archived: z.boolean(),
  parent: parentSchema,
  properties: z.record(z.string(), z.unknown()),
});
type Page = z.infer<typeof pageSchema>;
const markdownSchema = z.object({
  markdown: z.string(),
  truncated: z.boolean(),
  unknown_block_ids: z.array(z.string()),
  warnings: z.array(z.unknown()).optional(),
});
const listSchema = z.object({
  results: z.array(pageSchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  request_status: z.object({ type: z.string() }).optional(),
});
export const schemaProperties: Record<string, string> = {
  Name: 'title',
  Type: 'select',
  Scope: 'rich_text',
  Tags: 'multi_select',
  Source: 'rich_text',
  Status: 'select',
  SchemaVersion: 'number',
  OperationId: 'rich_text',
  OperationHash: 'rich_text',
  CreationOperationId: 'rich_text',
  CreationOperationHash: 'rich_text',
};
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new MemoryError('INCOMPLETE', 'Notion returned an unsupported or incomplete response.');
  return result.data;
}
function textProperty(page: Page, key: string, type = 'rich_text'): string {
  const value = parse(z.record(z.string(), z.unknown()), page.properties[key]);
  const items = parse(z.array(z.object({ plain_text: z.string() })), value[type]);
  return items.map((item) => item.plain_text).join('');
}
function selectProperty(page: Page, key: string): string {
  return parse(z.object({ select: z.object({ name: z.string() }) }), page.properties[key]).select
    .name;
}
function rich(content: string) {
  return { rich_text: content ? [{ type: 'text', text: { content } }] : [] };
}
function properties(input: MemoryInput, request: WriteRequest) {
  return {
    [request.kind === 'create' ? 'title' : 'Name']: {
      title: [{ type: 'text', text: { content: input.title } }],
    },
    Type: { select: { name: input.kind } },
    Scope: rich(input.scope),
    Tags: { multi_select: input.tags.map((name) => ({ name })) },
    Source: rich(input.source),
    Status: { select: { name: 'active' } },
    SchemaVersion: { number: 1 },
    OperationId: rich(request.operationId),
    OperationHash: rich(digest(request)),
    ...(request.kind === 'create'
      ? {
          CreationOperationId: rich(request.operationId),
          CreationOperationHash: rich(digest(request)),
        }
      : {}),
  };
}
export interface NotionOptions {
  writeEncoding?: 'raw-markdown-v1' | 'legacy-markdown';
  token: string;
  rootId: string;
  dataSourceId: string;
}
export class NotionClient implements SnapshotSource, WriteSource {
  private nextRequest = 0;
  private diagnostics: SnapshotDiagnostics = { coverage: 'validated-active-only', quarantined: [] };
  snapshotDiagnostics(): SnapshotDiagnostics {
    return structuredClone(this.diagnostics);
  }
  private quarantine(page: Page, reason: QuarantinedMemory['reason']): QuarantinedMemory {
    const safe = (key: string) => {
      try {
        return textProperty(page, key) || null;
      } catch {
        return null;
      }
    };
    return {
      id: page.id,
      reason,
      operationId: safe('OperationId'),
      requestHash: safe('OperationHash'),
    };
  }
  private titlePropertyId: string | undefined;
  constructor(
    private readonly options: NotionOptions,
    private readonly fetcher: typeof fetch = fetch,
    private readonly spacingMs = 350,
  ) {}
  private async request(
    path: string,
    method: string,
    body: unknown,
    signal: AbortSignal,
    readOnly = true,
  ): Promise<unknown> {
    // Origin is fixed. Redirects are forbidden so credentials cannot follow an external URL.
    for (let attempt = 0; attempt < 3; attempt++) {
      checkSignal(signal);
      const slot = Math.max(Date.now(), this.nextRequest);
      this.nextRequest = slot + this.spacingMs;
      if (slot > Date.now()) await delay(slot - Date.now(), undefined, { signal });
      let response: Response;
      try {
        response = await this.fetcher(`https://api.notion.com/v1/${path}`, {
          method,
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${this.options.token}`,
            'Notion-Version': '2026-03-11',
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
      } catch {
        checkSignal(signal);
        throw new MemoryError(
          readOnly ? 'REMOTE' : 'UNCERTAIN',
          readOnly
            ? 'Notion request failed or timed out.'
            : 'Notion write outcome requires reconciliation.',
        );
      }
      if (readOnly && (response.status === 429 || response.status >= 500) && attempt < 2) {
        const header = response.headers.get('retry-after');
        const seconds = header === null ? 0 : Number(header);
        const requested = Number.isFinite(seconds)
          ? seconds * 1000
          : Date.parse(header ?? '') - Date.now();
        const waitMs = Math.max(250 * 2 ** attempt, Number.isFinite(requested) ? requested : 0);
        await response.body?.cancel();
        if (waitMs > 120000)
          throw new MemoryError(
            'REMOTE',
            'Retry-After exceeds the local operation budget; retry later.',
          );
        await delay(waitMs, undefined, { signal });
        continue;
      }
      if (!response.ok || response.status === 202) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status))
          throw new MemoryError(
            'ACCESS',
            'Notion resource is inaccessible; absence does not prove deletion.',
          );
        throw new MemoryError(
          readOnly ? 'REMOTE' : 'UNCERTAIN',
          `Notion returned HTTP ${response.status}; operation not confirmed.`,
        );
      }
      const reader = response.body?.getReader();
      if (!reader) throw new MemoryError('INCOMPLETE', 'Notion returned no response body.');
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 2 * 1024 * 1024)
            throw new MemoryError(
              'INCOMPLETE',
              'Notion response exceeds the supported size limit.',
            );
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch {
        throw new MemoryError('INCOMPLETE', 'Notion returned invalid JSON.');
      }
    }
    throw new MemoryError('REMOTE', 'Notion retry budget exhausted.');
  }
  async boundary(signal: AbortSignal): Promise<void> {
    const root = parse(
      pageSchema,
      await this.request(`pages/${this.options.rootId}`, 'GET', undefined, signal),
    );
    if (root.in_trash || root.is_archived)
      throw new MemoryError('ACCESS', 'Configured root is archived or in trash.');
    const ds = parse(
      z.object({
        parent: parentSchema,
        in_trash: z.boolean(),
        properties: z.record(z.string(), z.object({ type: z.string(), id: z.string().optional() })),
      }),
      await this.request(`data_sources/${this.options.dataSourceId}`, 'GET', undefined, signal),
    );
    if (ds.in_trash || ds.parent.type !== 'database_id' || !ds.parent.database_id)
      throw new MemoryError(
        'ACCESS',
        'Data source must be a regular database under the configured root.',
      );
    const db = parse(
      z.object({ parent: parentSchema, in_trash: z.boolean() }),
      await this.request(`databases/${ds.parent.database_id}`, 'GET', undefined, signal),
    );
    if (
      db.in_trash ||
      db.parent.type !== 'page_id' ||
      normalizedId(db.parent.page_id ?? '') !== normalizedId(this.options.rootId)
    )
      throw new MemoryError(
        'ACCESS',
        'Memories database must be a direct child of the configured root.',
      );
    for (const [name, type] of Object.entries(schemaProperties))
      if (ds.properties[name]?.type !== type)
        throw new MemoryError('CONFIG', `Memories schema requires ${name} (${type}).`);
    this.titlePropertyId = ds.properties.Name?.id;
  }
  private belongs(page: Page): boolean {
    return (
      page.parent.type === 'data_source_id' &&
      normalizedId(page.parent.data_source_id ?? '') === normalizedId(this.options.dataSourceId)
    );
  }
  private inactive(page: Page): boolean {
    return page.in_trash || page.is_archived || selectProperty(page, 'Status') === 'archived';
  }
  private async page(id: string, signal: AbortSignal): Promise<Page> {
    return parse(pageSchema, await this.request(`pages/${id}`, 'GET', undefined, signal));
  }
  private async query(signal: AbortSignal, filter?: unknown, archived = false): Promise<Page[]> {
    const results: Page[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let count = 0; count < 1000; count++) {
      const list = parse(
        listSchema,
        await this.request(
          `data_sources/${this.options.dataSourceId}/query`,
          'POST',
          {
            page_size: 100,
            is_archived: archived,
            ...(cursor ? { start_cursor: cursor } : {}),
            ...(filter ? { filter } : {}),
          },
          signal,
        ),
      );
      if (list.request_status?.type === 'incomplete')
        throw new MemoryError(
          'INCOMPLETE',
          'Notion query was capped; no partial snapshot will be published.',
        );
      results.push(...list.results);
      if (!list.has_more) return results;
      if (!list.next_cursor || cursors.has(list.next_cursor))
        throw new MemoryError('INCOMPLETE', 'Notion pagination cursor is missing or repeated.');
      cursor = list.next_cursor;
      cursors.add(cursor);
    }
    throw new MemoryError('INCOMPLETE', 'Notion pagination exceeded the local safety bound.');
  }
  private async materialize(page: Page, signal: AbortSignal): Promise<Memory> {
    if (!this.belongs(page))
      throw new MemoryError('ACCESS', 'Page is outside the configured data source.');
    const schema = parse(
      z.object({ number: z.union([z.literal(1), z.literal(2)]) }),
      page.properties.SchemaVersion,
    );
    void schema;
    const status = selectProperty(page, 'Status');
    if (!['active', 'archived'].includes(status))
      throw new MemoryError('INCOMPLETE', 'Unsupported memory status.');
    const blocks = await this.blocks(page.id, signal);
    const raw =
      schema.number === 2
        ? decodeRawContainer(
            blocks,
            textProperty(page, 'OperationId'),
            textProperty(page, 'OperationHash'),
          )
        : null;
    if (schema.number === 2 && raw === null)
      throw new MemoryError(
        'INCOMPLETE',
        'Raw schema requires its exact controlled container; legacy fallback is forbidden.',
      );
    const content =
      raw === null
        ? parse(
            markdownSchema,
            await this.request(
              `pages/${page.id}/markdown?markdown_version=v1`,
              'GET',
              undefined,
              signal,
            ),
          )
        : { markdown: raw, truncated: false, unknown_block_ids: [] as string[], warnings: [] };
    if (content.truncated || content.unknown_block_ids.length || content.warnings?.length)
      throw new MemoryError(
        'INCOMPLETE',
        'Notion markdown is truncated, unsupported, or has warnings.',
      );
    const after = await this.page(page.id, signal);
    if (
      after.last_edited_time !== page.last_edited_time ||
      digest(after.properties) !== digest(page.properties) ||
      !this.belongs(after) ||
      this.inactive(after) !== this.inactive(page)
    )
      throw new MemoryError('CONFLICT', 'Page changed during snapshot read; refresh again.');
    const input = parse(inputSchema, {
      title: textProperty(page, 'Name', 'title'),
      kind: selectProperty(page, 'Type'),
      scope: textProperty(page, 'Scope'),
      tags: parse(
        z.object({ multi_select: z.array(z.object({ name: z.string() })) }),
        page.properties.Tags,
      ).multi_select.map((t) => t.name),
      source: textProperty(page, 'Source'),
      markdown: content.markdown,
    });
    return {
      ...input,
      contentEncoding: raw === null ? 'legacy-markdown' : rawContainerEncoding(blocks),
      id: page.id,
      updatedAt: page.last_edited_time,
      revision: digest({
        updatedAt: page.last_edited_time,
        properties: page.properties,
        markdown: content.markdown,
      }),
    };
  }
  async snapshot(previous: Memory[], signal: AbortSignal): Promise<Memory[]> {
    await this.boundary(signal);
    const pages = await this.query(signal);
    const seen = new Set<string>();
    const memories: Memory[] = [];
    const quarantined: QuarantinedMemory[] = [];
    for (const page of pages) {
      const id = normalizedId(page.id);
      if (seen.has(id))
        throw new MemoryError('INCOMPLETE', 'Duplicate page in paginated snapshot.');
      seen.add(id);
      if (!this.belongs(page))
        throw new MemoryError('ACCESS', 'Query returned an out-of-scope page.');
      try {
        if (this.inactive(page)) continue;
        if (selectProperty(page, 'Status') === 'updating') {
          quarantined.push(this.quarantine(page, 'pending-operation'));
          continue;
        }
        memories.push(await this.materialize(page, signal));
      } catch (error) {
        if (!(error instanceof MemoryError) || error.code !== 'INCOMPLETE') throw error;
        quarantined.push(this.quarantine(page, 'unsupported-content'));
      }
    }
    for (const old of previous)
      if (!seen.has(normalizedId(old.id))) {
        const missing = await this.page(old.id, signal); // 404 is ambiguous and fails the entire refresh.
        if (this.belongs(missing) && !this.inactive(missing))
          throw new MemoryError(
            'INCOMPLETE',
            'Previously cached page is missing from query but still active.',
          );
      }
    await this.boundary(signal); // Catch source movement or revoked access during traversal.
    this.diagnostics = { coverage: 'validated-active-only', quarantined };
    return memories;
  }
  async reconcile(request: WriteRequest, signal: AbortSignal): Promise<WriteResult | null> {
    await this.boundary(signal);
    const filter = {
      property: 'CreationOperationId',
      rich_text: { equals: request.operationId },
    };
    const candidates = request.id
      ? [await this.page(request.id, signal)]
      : [...(await this.query(signal, filter)), ...(await this.query(signal, filter, true))];
    if (candidates.length > 1)
      throw new MemoryError(
        'UNCERTAIN',
        'Multiple pages match operation_id; manual reconciliation required.',
      );
    const page = candidates[0];
    if (!page) return null;
    if (!this.belongs(page))
      throw new MemoryError('ACCESS', 'Operation page is outside the configured data source.');
    if (
      textProperty(page, request.kind === 'create' ? 'CreationOperationId' : 'OperationId') !==
      request.operationId
    )
      return null;
    if (
      textProperty(page, request.kind === 'create' ? 'CreationOperationHash' : 'OperationHash') !==
      digest(request)
    )
      throw new MemoryError('CONFLICT', 'operation_id was used with different content.');
    if (request.kind === 'archive')
      return this.inactive(page) ? { id: page.id, revision: digest(page), archived: true } : null;
    if (selectProperty(page, 'Status') === 'updating')
      throw new MemoryError(
        'UNCERTAIN',
        'Remote operation is incomplete; manual recovery required.',
      );
    if (this.inactive(page))
      throw new MemoryError('UNCERTAIN', 'Operation page has since been archived.');
    const memory = await this.materialize(page, signal);
    const { id, revision, updatedAt, contentEncoding, ...input } = memory;
    void updatedAt;
    const { markdown: actualMarkdown, ...actualMetadata } = input;
    const { markdown: expectedMarkdown, ...expectedMetadata } = request.input!;
    const comparison =
      contentEncoding === 'raw-markdown-v1' || contentEncoding === 'raw-markdown-v2'
        ? {
            equal: expectedMarkdown === actualMarkdown,
            exact: expectedMarkdown === actualMarkdown,
            normalization: [] as string[],
          }
        : compareMarkdown(expectedMarkdown, actualMarkdown);
    if (digest(actualMetadata) !== digest(expectedMetadata) || !comparison.equal)
      throw new MemoryError(
        'UNCERTAIN',
        'Remote content differs from requested content; inspect before any new write.',
      );
    return {
      id,
      revision,
      archived: false,
      ...(comparison.exact
        ? {}
        : {
            verification: {
              exact: false as const,
              mode: comparison.normalization.includes('technical-basename-code-protection')
                ? ('notion-v1-technical-literal-protection' as const)
                : comparison.normalization.includes('windows-absolute-path-code-protection')
                  ? ('notion-v1-literal-path-protection' as const)
                  : ('notion-v1-block-normalization' as const),
              normalizedFields: ['markdown'] as ['markdown'],
              normalization: comparison.normalization,
              codeWhitespacePreserved: true as const,
              warning: comparison.normalization.includes('technical-basename-code-protection')
                ? 'Recognized technical file names were protected as inline code; all literal characters, other nonblank content and existing code bytes were verified.'
                : comparison.normalization.includes('windows-absolute-path-code-protection')
                  ? 'Bare Windows absolute paths were protected as inline code; all path characters, other nonblank content and existing code bytes were verified.'
                  : 'Notion normalized block separators; all nonblank content and fenced-code bytes were verified.',
            },
          }),
    };
  }
  private async blocks(id: string, signal: AbortSignal): Promise<any[]> {
    const output: any[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let count = 0; count < 100; count++) {
      const value = parse(
        z.object({
          results: z.array(
            z
              .object({ object: z.literal('block'), id: z.string(), type: z.string() })
              .passthrough(),
          ),
          has_more: z.boolean(),
          next_cursor: z.string().nullable(),
        }),
        await this.request(
          `blocks/${id}/children?page_size=100${cursor ? '&start_cursor=' + encodeURIComponent(cursor) : ''}`,
          'GET',
          undefined,
          signal,
        ),
      );
      output.push(...value.results);
      if (!value.has_more) return output;
      if (!value.next_cursor || cursors.has(value.next_cursor))
        throw new MemoryError('INCOMPLETE', 'Invalid block pagination.');
      cursor = value.next_cursor;
      cursors.add(cursor);
    }
    throw new MemoryError('INCOMPLETE', 'Block pagination exceeded safety bound.');
  }
  private async executeRaw(request: WriteRequest, signal: AbortSignal): Promise<WriteResult> {
    let page: Page;
    let previous: any[] = [];
    if (request.kind === 'create') {
      if (this.titlePropertyId !== 'title')
        throw new MemoryError('CONFIG', 'Title property ID was not validated.');
      page = parse(
        pageSchema,
        await this.request(
          'pages',
          'POST',
          {
            parent: { type: 'data_source_id', data_source_id: this.options.dataSourceId },
            properties: {
              ...properties(request.input!, request),
              Status: { select: { name: 'updating' } },
              SchemaVersion: { number: 2 },
            },
          },
          signal,
          false,
        ),
      );
    } else {
      page = await this.page(request.id!, signal);
      if (!this.belongs(page) || this.inactive(page))
        throw new MemoryError('ACCESS', 'Memory outside active source.');
      const current = await this.materialize(page, signal);
      if (current.revision !== request.expectedRevision)
        throw new MemoryError('CONFLICT', 'expected_revision no longer matches.');
      previous = await this.blocks(page.id, signal);
      const after = await this.page(page.id, signal);
      if (
        after.last_edited_time !== page.last_edited_time ||
        digest(after.properties) !== digest(page.properties)
      )
        throw new MemoryError('CONFLICT', 'Page changed before pending publication.');
      await this.request(
        `pages/${page.id}`,
        'PATCH',
        {
          properties: {
            Status: { select: { name: 'updating' } },
            OperationId: rich(request.operationId),
            OperationHash: rich(digest(request)),
          },
        },
        signal,
        false,
      );
      page = await this.page(page.id, signal);
    }
    if (
      !this.belongs(page) ||
      this.inactive(page) ||
      selectProperty(page, 'Status') !== 'updating' ||
      textProperty(page, 'OperationId') !== request.operationId ||
      textProperty(page, 'OperationHash') !== digest(request)
    )
      throw new MemoryError('UNCERTAIN', 'Pending page identity or operation was not confirmed.');
    const pendingProperties = digest(page.properties);
    const appended = parse(
      z.object({
        results: z.array(
          z.object({ object: z.literal('block'), id: z.string(), type: z.string() }).passthrough(),
        ),
      }),
      await this.request(
        `blocks/${page.id}/children`,
        'PATCH',
        { children: [rawContainer(request)] },
        signal,
        false,
      ),
    );
    if (
      decodeRawContainer(appended.results, request.operationId, digest(request)) !==
      request.input!.markdown
    )
      throw new MemoryError('UNCERTAIN', 'Raw append did not preserve exact content.');
    const newId = appended.results[0]!.id;
    const staged = await this.blocks(page.id, signal);
    const newBlock = staged.filter((block) => block.id === newId);
    if (
      decodeRawContainer(newBlock, request.operationId, digest(request)) !== request.input!.markdown
    )
      throw new MemoryError('UNCERTAIN', 'Raw block readback differs; pending page isolated.');
    const currentPage = await this.page(page.id, signal);
    if (!this.belongs(currentPage) || digest(currentPage.properties) !== pendingProperties)
      throw new MemoryError('CONFLICT', 'Page properties changed during pending write.');
    for (const old of previous) {
      const observed = staged.find((block) => block.id === old.id);
      if (!observed || digest(observed) !== digest(old))
        throw new MemoryError('CONFLICT', 'Original block changed; no cleanup attempted.');
    }
    // The replacement has already been read back exactly before original
    // blocks are removed. Every mutation is sent once, with no auto-resume.
    for (const old of previous)
      await this.request(`blocks/${old.id}`, 'PATCH', { in_trash: true }, signal, false);
    const finalBlocks = await this.blocks(page.id, signal);
    if (
      decodeRawContainer(finalBlocks, request.operationId, digest(request)) !==
      request.input!.markdown
    )
      throw new MemoryError('UNCERTAIN', 'Replacement is incomplete; pending page isolated.');
    const beforePublish = await this.page(page.id, signal);
    if (!this.belongs(beforePublish) || digest(beforePublish.properties) !== pendingProperties)
      throw new MemoryError('CONFLICT', 'Page changed before publication.');
    await this.request(
      `pages/${page.id}`,
      'PATCH',
      { properties: { ...properties(request.input!, request), SchemaVersion: { number: 2 } } },
      signal,
      false,
    );
    const result = await this.reconcile(request, signal);
    if (!result || normalizedId(result.id) !== normalizedId(page.id))
      throw new MemoryError('UNCERTAIN', 'Raw write could not be verified.');
    return result;
  }
  async preflight(request: WriteRequest, signal: AbortSignal): Promise<void> {
    if (request.input) rawContainer(request); // Validate lossless UTF-8/chunking before any mutation.
    await this.boundary(signal);
    if (request.kind === 'create') return;
    const page = await this.page(request.id!, signal);
    if (!this.belongs(page) || this.inactive(page))
      throw new MemoryError('ACCESS', 'Memory is outside the active source.');
    if ((await this.materialize(page, signal)).revision !== request.expectedRevision)
      throw new MemoryError(
        'CONFLICT',
        'expected_revision no longer matches; no remote mutation was attempted.',
      );
  }
  async operationTarget(request: WriteRequest, signal: AbortSignal): Promise<string | null> {
    await this.boundary(signal);
    if (request.id) return request.id;
    const pages = await this.query(signal, {
      property: 'CreationOperationId',
      rich_text: { equals: request.operationId },
    });
    if (pages.length > 1)
      throw new MemoryError(
        'UNCERTAIN',
        'Multiple pages match the unresolved authority operation.',
      );
    const page = pages[0];
    if (!page) return null;
    if (!this.belongs(page) || textProperty(page, 'CreationOperationHash') !== digest(request))
      throw new MemoryError('CONFLICT', 'Unresolved authority target identity differs.');
    return page.id;
  }
  async inspectPending(request: WriteRequest, signal: AbortSignal) {
    await this.boundary(signal);
    const candidates = request.id
      ? [await this.page(request.id, signal)]
      : await this.query(signal, {
          property: 'CreationOperationId',
          rich_text: { equals: request.operationId },
        });
    if (candidates.length !== 1)
      throw new MemoryError(
        'UNCERTAIN',
        'Pending inspection requires exactly one original operation page.',
      );
    const page = candidates[0]!;
    if (
      !this.belongs(page) ||
      this.inactive(page) ||
      textProperty(page, 'OperationId') !== request.operationId ||
      textProperty(page, 'OperationHash') !== digest(request)
    )
      throw new MemoryError('CONFLICT', 'Original pending identity does not match.');
    if (selectProperty(page, 'Status') !== 'updating')
      return { pageId: page.id, canFinalize: false, pendingRevision: null, reason: 'not-pending' };
    const blocks = await this.blocks(page.id, signal);
    let matches = false;
    try {
      matches =
        decodeRawContainer(blocks, request.operationId, digest(request)) ===
        request.input?.markdown;
    } catch {
      /* Fail closed, never resume missing/extra blocks. */
    }
    const after = await this.page(page.id, signal);
    if (
      page.last_edited_time !== after.last_edited_time ||
      digest(page.properties) !== digest(after.properties) ||
      !this.belongs(after)
    )
      throw new MemoryError('CONFLICT', 'Pending page changed during inspection.');
    return {
      pageId: page.id,
      canFinalize: matches,
      pendingRevision: matches ? digest({ page, blocks }) : null,
      reason: matches ? 'exact-original-raw-container' : 'incomplete-or-unrecognized-body',
    };
  }
  async finalizePending(
    request: WriteRequest,
    pendingRevision: string,
    signal: AbortSignal,
  ): Promise<WriteResult> {
    const inspection = await this.inspectPending(request, signal);
    if (
      !inspection.canFinalize ||
      inspection.pendingRevision !== pendingRevision ||
      request.kind === 'archive'
    )
      throw new MemoryError(
        'CONFLICT',
        'Explicit finalization requires a fresh matching inspection and complete original raw content.',
      );
    await this.request(
      `pages/${inspection.pageId}`,
      'PATCH',
      { properties: { ...properties(request.input!, request), SchemaVersion: { number: 2 } } },
      signal,
      false,
    );
    const result = await this.reconcile(request, signal);
    if (!result)
      throw new MemoryError(
        'UNCERTAIN',
        'Finalization requires original-operation reconciliation.',
      );
    return result;
  }
  async execute(request: WriteRequest, signal: AbortSignal): Promise<WriteResult> {
    await this.boundary(signal);
    if (request.kind !== 'archive' && this.options.writeEncoding !== 'legacy-markdown')
      return this.executeRaw(request, signal);
    if (request.kind === 'create') {
      // Supplying markdown at POST creation can extract its leading H1, even
      // when the title property ID is explicit. Create a visible pending page,
      // replace its body, verify that body, and only then publish it as active.
      if (this.titlePropertyId !== 'title')
        throw new MemoryError(
          'CONFIG',
          'Memories Name must expose the title property ID before creating a page.',
        );
      const page = parse(
        pageSchema,
        await this.request(
          'pages',
          'POST',
          {
            parent: { type: 'data_source_id', data_source_id: this.options.dataSourceId },
            properties: {
              ...properties(request.input!, request),
              Status: { select: { name: 'updating' } },
            },
          },
          signal,
          false,
        ),
      );
      if (
        !this.belongs(page) ||
        page.in_trash ||
        page.is_archived ||
        selectProperty(page, 'Status') !== 'updating' ||
        textProperty(page, 'CreationOperationId') !== request.operationId ||
        textProperty(page, 'CreationOperationHash') !== digest(request)
      )
        throw new MemoryError(
          'UNCERTAIN',
          'Created page identity or pending marker was not confirmed; no further mutation attempted.',
        );
      const written = parse(
        markdownSchema,
        await this.request(
          `pages/${page.id}/markdown`,
          'PATCH',
          {
            type: 'replace_content',
            replace_content: { new_str: prepareMarkdown(request.input!.markdown) },
            markdown_version: 'v1',
            allow_async: false,
          },
          signal,
          false,
        ),
      );
      if (written.truncated || written.unknown_block_ids.length || written.warnings?.length)
        throw new MemoryError(
          'UNCERTAIN',
          'Markdown write returned warnings or incomplete content; pending status preserved.',
        );
      if (!compareMarkdown(request.input!.markdown, written.markdown).equal)
        throw new MemoryError(
          'UNCERTAIN',
          'Markdown round trip changed content; pending status preserved for manual recovery.',
        );
      await this.request(
        `pages/${page.id}`,
        'PATCH',
        { properties: properties(request.input!, request) },
        signal,
        false,
      );
      const result = await this.reconcile(request, signal);
      if (!result || normalizedId(result.id) !== normalizedId(page.id))
        throw new MemoryError('UNCERTAIN', 'Created page could not be verified.');
      return result;
    }
    const page = await this.page(request.id!, signal);
    if (!this.belongs(page) || this.inactive(page))
      throw new MemoryError('ACCESS', 'Memory is outside the active data source.');
    const current = await this.materialize(page, signal);
    if (current.revision !== request.expectedRevision)
      throw new MemoryError(
        'CONFLICT',
        'expected_revision no longer matches; fetch and review before writing.',
      );
    if (request.kind === 'archive') {
      await this.request(
        `pages/${page.id}`,
        'PATCH',
        {
          properties: {
            Status: { select: { name: 'archived' } },
            OperationId: rich(request.operationId),
            OperationHash: rich(digest(request)),
          },
        },
        signal,
        false,
      );
    } else {
      // Publish a visible pending marker before the first of the non-atomic updates.
      await this.request(
        `pages/${page.id}`,
        'PATCH',
        {
          properties: {
            Status: { select: { name: 'updating' } },
            OperationId: rich(request.operationId),
            OperationHash: rich(digest(request)),
          },
        },
        signal,
        false,
      );
      const response = parse(
        markdownSchema,
        await this.request(
          `pages/${page.id}/markdown`,
          'PATCH',
          {
            type: 'replace_content',
            replace_content: { new_str: prepareMarkdown(request.input!.markdown) },
            markdown_version: 'v1',
            allow_async: false,
          },
          signal,
          false,
        ),
      );
      if (response.truncated || response.unknown_block_ids.length || response.warnings?.length)
        throw new MemoryError(
          'UNCERTAIN',
          'Markdown write returned warnings or incomplete content.',
        );
      if (!compareMarkdown(request.input!.markdown, response.markdown).equal)
        throw new MemoryError(
          'UNCERTAIN',
          'Markdown round trip changed content; pending status preserved for manual recovery.',
        );
      await this.request(
        `pages/${page.id}`,
        'PATCH',
        { properties: properties(request.input!, request) },
        signal,
        false,
      );
    }
    const verified = await this.reconcile(request, signal);
    if (!verified) throw new MemoryError('UNCERTAIN', 'Write could not be verified.');
    return verified;
  }
}
