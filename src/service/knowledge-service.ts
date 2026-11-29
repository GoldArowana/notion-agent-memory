import { canonicalHash, DefinitiveWriteError, normalizeId } from '../domain/types.js';
import type {
  AppendBlocksInput,
  ArchiveInput,
  CreateInput,
  PageFields,
  PageSnapshot,
  SearchInput,
  UpdateInput,
} from '../domain/types.js';
import { astFromBlocks, nodeFromNative } from '../notion/ast.js';
import { renderMarkdown } from '../notion/markdown-codec.js';
import type { ReconcileStats } from '../notion/block-reconciler.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

export interface KnowledgeApi {
  validateSchema(): Promise<void>;
  listPages(since: string | null): AsyncIterable<{ id: string; last_edited_time: string }>;
  getPage(id: string): Promise<PageSnapshot>;
  createPage(fields: PageFields & { title: string }): Promise<{ id: string }>;
  updatePage(
    id: string,
    fields: PageFields,
    current?: PageSnapshot,
  ): Promise<{ id: string; telemetry: ReconcileStats; noChanges?: true }>;
  appendSection(
    parentId: string,
    markdown: string,
    position?: 'end' | { after: string },
  ): Promise<ReconcileStats>;
  archivePage(id: string): Promise<{ id: string }>;
}

interface ServiceOptions {
  dataSourceId: string;
  rootId?: string;
  enableWrites: boolean;
}

type Action = 'create' | 'update' | 'append' | 'archive';
interface WriteResult extends Partial<ReconcileStats> {
  action: Action;
  operation_id: string;
  page_id: string;
  cache_refreshed: boolean;
}

const WATERMARK = 'last_synced_edited_time';

function hasExpiredMedia(page: PageSnapshot): boolean {
  return (
    page.source.status === 'active' &&
    page.media_assets.some(
      (asset) =>
        asset.hosting_type === 'notion_hosted' &&
        asset.url_expires_at !== null &&
        Date.parse(asset.url_expires_at) <= Date.now(),
    )
  );
}

function describePage(page: PageSnapshot) {
  const { source, blocks, media_assets } = page;
  const body_markdown = renderMarkdown(astFromBlocks(blocks));
  const depths = new Map<string, number>();
  const outline = blocks.map((block) => {
    const parent = block.parent_block_id;
    const depth = parent === null ? 0 : (depths.get(parent) ?? 0) + 1;
    depths.set(block.block_id, depth);
    return {
      block_id: block.block_id,
      parent_block_id: parent,
      block_type: block.block_type,
      position: block.position,
      depth,
      plain_text: block.plain_text,
    };
  });
  const markdown = ['# ' + source.title, body_markdown].filter(Boolean).join('\n\n');
  return { source, markdown, body_markdown, outline, media_assets };
}

const childContainers = new Set([
  'paragraph',
  'quote',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'toggle',
  'callout',
]);
function headingLevel(type: string): number {
  return /^heading_[123]$/.test(type) ? Number(type.at(-1)) : 0;
}

/** A plain heading is a section delimiter. Its content is held by following siblings. */
function appendDestination(
  page: PageSnapshot,
  target?: string,
): { parent: string; position: 'end' | { after: string } } {
  const pageId = page.source.page_id;
  if (!target || target === pageId) return { parent: pageId, position: 'end' };
  const blocksById = new Map(page.blocks.map((block) => [block.block_id, block]));
  const block = blocksById.get(target);
  if (!block) throw new DefinitiveWriteError('Target block is outside the guarded page');
  const astType = (row: PageSnapshot['blocks'][number]) =>
    nodeFromNative(row.block_id, row.block_type, row.rich_metadata).type;
  for (let ancestorId = block.parent_block_id; ancestorId !== null;) {
    const ancestor = blocksById.get(ancestorId);
    if (!ancestor || astType(ancestor) === 'readonly') {
      throw new DefinitiveWriteError('Cannot append inside a read-only subtree');
    }
    ancestorId = ancestor.parent_block_id;
  }
  if (astType(block) === 'readonly') {
    throw new DefinitiveWriteError(
      'Target is a read-only block and does not support editable children',
    );
  }
  const level = headingLevel(block.block_type);
  if (level && block.rich_metadata.is_toggleable !== true) {
    let last = block;
    const siblings = page.blocks
      .filter(
        (sibling) =>
          sibling.parent_block_id === block.parent_block_id && sibling.position > block.position,
      )
      .sort((a, b) => a.position - b.position);
    for (const sibling of siblings) {
      const nextLevel = headingLevel(sibling.block_type);
      if (nextLevel && nextLevel <= level) break;
      last = sibling;
    }
    return { parent: block.parent_block_id ?? pageId, position: { after: last.block_id } };
  }
  if (!childContainers.has(block.block_type) && !level) {
    throw new DefinitiveWriteError('Target block does not support editable children');
  }
  return { parent: block.block_id, position: 'end' };
}

function validateContent(fields: PageFields): void {
  if (fields.blocks !== undefined && fields.markdown !== undefined) {
    throw new DefinitiveWriteError('Provide either markdown or blocks for the page body');
  }
}

/** A single service instance coordinates mutations and cache refreshes for one bound data source. */
export class KnowledgeService {
  private tail: Promise<void> = Promise.resolve();
  private readonly dataSourceId: string;

  constructor(
    private readonly store: SqliteStore,
    private readonly api: KnowledgeApi,
    private readonly options: ServiceOptions,
  ) {
    this.dataSourceId = normalizeId(options.dataSourceId);
    this.store.bind(this.dataSourceId);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  status() {
    return {
      data_source_id: this.dataSourceId,
      root_id: this.options.rootId ?? null,
      writes_enabled: this.options.enableWrites,
      counts: this.store.stats(),
      last_synced_edited_time: this.store.getState(WATERMARK),
    };
  }

  private async fetchBoundPage(id: string) {
    const page = await this.api.getPage(id);
    if (
      normalizeId(page.source.page_id) !== id ||
      normalizeId(page.source.data_source_id) !== this.dataSourceId
    ) {
      throw new Error('Page is outside the bound data source');
    }
    return page;
  }

  sync({ force_full = false }: { force_full?: boolean } = {}) {
    return this.serialize(async () => {
      await this.api.validateSchema();
      const previous = this.store.getState(WATERMARK);
      const since = force_full ? null : previous;
      const seen = new Set<string>();
      let watermark = previous;
      for await (const entry of this.api.listPages(since)) {
        const id = normalizeId(entry.id);
        const edited = new Date(entry.last_edited_time).toISOString();
        if (!watermark || edited > watermark) watermark = edited;
        // A page may reappear after being edited between cursor requests. Fetch it again
        // before advancing the watermark beyond that edit.
        this.store.upsertPage(await this.fetchBoundPage(id));
        seen.add(id);
      }
      const archived = since === null ? this.store.archiveMissing(seen) : 0;
      if (watermark !== null) this.store.setState(WATERMARK, watermark);
      return {
        mode: since === null ? 'full' : 'incremental',
        indexed: seen.size,
        archived,
        last_synced_edited_time: watermark,
      };
    });
  }

  search(input: SearchInput) {
    return this.store.search(input);
  }

  async getPage(pageId: string) {
    const id = normalizeId(pageId);
    const cached = this.store.getPage(id);
    if (cached && !hasExpiredMedia(cached)) return describePage(cached);
    return this.serialize(async () => {
      const existing = this.store.getPage(id);
      if (existing && !hasExpiredMedia(existing)) return describePage(existing);
      const page = await this.fetchBoundPage(id);
      if (hasExpiredMedia(page))
        throw new Error('Notion returned an expired media URL. Retry the page read.');
      this.store.upsertPage(page);
      return describePage(this.store.getPage(id)!);
    });
  }

  async createPage(input: CreateInput) {
    validateContent(input);
    return this.write('create', input, () => this.api.createPage(input));
  }

  async updatePage(input: UpdateInput) {
    validateContent(input);
    if (
      input.title === undefined &&
      input.kind === undefined &&
      input.scope === undefined &&
      input.tags === undefined &&
      input.markdown === undefined &&
      !input.blocks?.length
    ) {
      throw new Error('Update requires at least one page property or block');
    }
    const id = normalizeId(input.page_id);
    return this.write('update', { ...input, page_id: id }, (current) =>
      this.api.updatePage(id, input, current),
    );
  }

  async appendBlocks(input: AppendBlocksInput) {
    if (!input.markdown.trim())
      throw new DefinitiveWriteError('Append requires a Markdown fragment');
    const id = normalizeId(input.page_id);
    const normalized = {
      ...input,
      page_id: id,
      ...(input.target_block_id === undefined
        ? {}
        : { target_block_id: normalizeId(input.target_block_id) }),
    };
    return this.write('append', normalized, async (current) => {
      const { parent, position } = appendDestination(current!, normalized.target_block_id);
      const telemetry = await this.api.appendSection(parent, input.markdown, position);
      return { id, telemetry };
    });
  }

  archivePage(input: ArchiveInput) {
    const id = normalizeId(input.page_id);
    return this.write('archive', { ...input, page_id: id }, () => this.api.archivePage(id));
  }

  private async preflight(id: string, input: UpdateInput | ArchiveInput) {
    if (!input.expected_last_edited_time && !input.expected_content_hash) {
      throw new DefinitiveWriteError('Provide expected_last_edited_time or expected_content_hash');
    }
    const page = await this.fetchBoundPage(id);
    const { source } = page;
    if (source.status !== 'active') throw new DefinitiveWriteError('Page is archived');
    if (
      input.expected_last_edited_time &&
      Date.parse(source.last_edited_time) !== Date.parse(input.expected_last_edited_time)
    ) {
      throw new DefinitiveWriteError('Conflict: last_edited_time changed');
    }
    if (
      input.expected_content_hash &&
      source.content_hash.toLowerCase() !== input.expected_content_hash.toLowerCase()
    ) {
      throw new DefinitiveWriteError('Conflict: content_hash changed');
    }
    return page;
  }

  private async write(
    action: Action,
    input: CreateInput | UpdateInput | ArchiveInput | AppendBlocksInput,
    mutate: (
      current?: PageSnapshot,
    ) => Promise<{ id: string; telemetry?: ReconcileStats; noChanges?: true }>,
  ): Promise<WriteResult> {
    if (!this.options.enableWrites) throw new Error('Writes are disabled');
    const operationId = normalizeId(input.operation_id);
    const target = 'page_id' in input ? input.page_id : null;
    const hash = canonicalHash({ action, ...input, operation_id: operationId });
    return this.serialize(async () => {
      const { fresh, operation } = this.store.claimOperation(
        operationId,
        hash,
        action === 'append' ? 'update' : action,
        target,
      );
      if (!fresh) {
        if (operation.request_hash !== hash)
          throw new Error('Operation ID was used with a different request');
        if (operation.state === 'pending')
          throw new Error('Operation is pending; verify the remote outcome before retrying');
        if (!operation.result_json) throw new Error('Operation is missing its recorded result');
        const result = JSON.parse(operation.result_json);
        if (operation.state === 'failed') throw new Error(result.message);
        return result as WriteResult;
      }
      const recordFailure = (error: unknown) => {
        this.store.settleOperation(operationId, 'failed', {
          message: error instanceof Error ? error.message : 'Write failed',
        });
      };
      let current: PageSnapshot | undefined;
      try {
        await this.api.validateSchema();
        if ('page_id' in input) current = await this.preflight(input.page_id, input);
      } catch (error) {
        // A transient read failure happened before any mutation was dispatched.
        if (error instanceof DefinitiveWriteError) recordFailure(error);
        else this.store.releaseUnsentOperation(operationId, hash);
        throw error;
      }
      let id: string;
      let telemetry: ReconcileStats | undefined;
      let confirmedSnapshot: PageSnapshot | undefined;
      try {
        const response = await mutate(current);
        id = normalizeId(response.id);
        telemetry = response.telemetry;
        if (response.noChanges) confirmedSnapshot = current;
        if (target !== null && target !== id)
          throw new Error('Unexpected page ID in mutation response');
      } catch (error) {
        if (error instanceof DefinitiveWriteError) {
          recordFailure(error);
          throw error;
        }
        throw new Error(
          'Write outcome is uncertain; operation remains pending. Verify the remote page before retrying.',
          { cause: error },
        );
      }
      const result = {
        action,
        operation_id: operationId,
        page_id: id,
        cache_refreshed: true,
        ...telemetry,
      };
      try {
        if (action === 'archive') this.store.markArchived(id);
        else this.store.upsertPage(confirmedSnapshot ?? (await this.fetchBoundPage(id)));
      } catch {
        // The remote operation has succeeded. Cache repair must never replay a mutation.
        result.cache_refreshed = false;
      }
      this.store.settleOperation(operationId, 'completed', result, id);
      return result;
    });
  }
}
