import { canonicalHash, DefinitiveWriteError, normalizeId } from '../domain/types.js';
import type {
  ArchiveInput,
  CreateInput,
  PageFields,
  PageSnapshot,
  SearchInput,
  UpdateInput,
} from '../domain/types.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

export interface KnowledgeApi {
  validateSchema(): Promise<void>;
  listPages(since: string | null): AsyncIterable<{ id: string; last_edited_time: string }>;
  getPage(id: string): Promise<PageSnapshot>;
  createPage(fields: PageFields & { title: string }): Promise<{ id: string }>;
  updatePage(id: string, fields: PageFields): Promise<{ id: string }>;
  archivePage(id: string): Promise<{ id: string }>;
}

interface ServiceOptions {
  dataSourceId: string;
  rootId?: string;
  enableWrites: boolean;
}

type Action = 'create' | 'update' | 'archive';
interface WriteResult {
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

function describePage({ source, blocks, media_assets }: PageSnapshot) {
  const depths = new Map<string, number>();
  const tables = new Map<string, { rows: string[]; indent: string; hasHeader: boolean }>();
  const fragments: (string | string[])[] = [`# ${source.title}`];
  // SqliteStore supplies document order, with each parent preceding its children.
  const outline = blocks.map((block) => {
    const parent = block.parent_block_id;
    const depth = parent === null ? 0 : (depths.get(parent) ?? 0) + 1;
    depths.set(block.block_id, depth);
    const indent = '  '.repeat(depth);
    const table = parent === null ? undefined : tables.get(parent);
    if (block.block_type === 'table') {
      const rows: string[] = [];
      tables.set(block.block_id, {
        rows,
        indent,
        hasHeader: block.rich_metadata.has_column_header === true,
      });
      fragments.push(rows);
    } else if (block.block_type === 'table_row' && table) {
      const row = table.indent + block.markdown_fragment.replace(/\r?\n/g, '<br>');
      if (table.rows.length === 0) {
        const cells = block.rich_metadata.cells;
        const width = Array.isArray(cells) ? Math.max(1, cells.length) : 1;
        table.rows.push(table.hasHeader ? row : table.indent + '|' + ' |'.repeat(width));
        table.rows.push(table.indent + '|' + ' --- |'.repeat(width));
        if (!table.hasHeader) table.rows.push(row);
      } else {
        table.rows.push(row);
      }
    } else if (block.markdown_fragment) {
      fragments.push(
        block.markdown_fragment
          .split('\n')
          .map((line) => indent + line)
          .join('\n'),
      );
    }
    return {
      block_id: block.block_id,
      parent_block_id: parent,
      block_type: block.block_type,
      position: block.position,
      depth,
      plain_text: block.plain_text,
    };
  });
  const markdown = fragments
    .map((part) => (Array.isArray(part) ? part.join('\n') : part))
    .filter(Boolean)
    .join('\n\n');
  return { source, markdown, outline, media_assets };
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

  createPage(input: CreateInput) {
    return this.write('create', input, () => this.api.createPage(input));
  }

  async updatePage(input: UpdateInput) {
    if (
      input.title === undefined &&
      input.kind === undefined &&
      input.scope === undefined &&
      input.tags === undefined &&
      !input.blocks?.length
    ) {
      throw new Error('Update requires at least one page property or block');
    }
    const id = normalizeId(input.page_id);
    return this.write('update', { ...input, page_id: id }, () => this.api.updatePage(id, input));
  }

  archivePage(input: ArchiveInput) {
    const id = normalizeId(input.page_id);
    return this.write('archive', { ...input, page_id: id }, () => this.api.archivePage(id));
  }

  private async preflight(id: string, input: UpdateInput | ArchiveInput) {
    if (!input.expected_last_edited_time && !input.expected_content_hash) {
      throw new DefinitiveWriteError('Provide expected_last_edited_time or expected_content_hash');
    }
    const { source } = await this.fetchBoundPage(id);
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
  }

  private async write(
    action: Action,
    input: CreateInput | UpdateInput | ArchiveInput,
    mutate: () => Promise<{ id: string }>,
  ): Promise<WriteResult> {
    if (!this.options.enableWrites) throw new Error('Writes are disabled');
    const operationId = normalizeId(input.operation_id);
    const target = 'page_id' in input ? input.page_id : null;
    const hash = canonicalHash({ action, ...input, operation_id: operationId });
    return this.serialize(async () => {
      const { fresh, operation } = this.store.claimOperation(operationId, hash, action, target);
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
      try {
        await this.api.validateSchema();
        if ('page_id' in input) await this.preflight(input.page_id, input);
      } catch (error) {
        // A transient read failure happened before any mutation was dispatched.
        if (error instanceof DefinitiveWriteError) recordFailure(error);
        else this.store.releaseUnsentOperation(operationId, hash);
        throw error;
      }
      let id: string;
      try {
        id = normalizeId((await mutate()).id);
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
      const result = { action, operation_id: operationId, page_id: id, cache_refreshed: true };
      try {
        if (action === 'archive') this.store.markArchived(id);
        else this.store.upsertPage(await this.fetchBoundPage(id));
      } catch {
        // The remote operation has succeeded. Cache repair must never replay a mutation.
        result.cache_refreshed = false;
      }
      this.store.settleOperation(operationId, 'completed', result, id);
      return result;
    });
  }
}
