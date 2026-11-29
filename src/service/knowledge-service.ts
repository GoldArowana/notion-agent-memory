import { fileURLToPath } from 'node:url';
import {
  canonicalHash,
  DefinitiveWriteError,
  PageVersionConflictError,
  normalizeId,
  NOTION_ID_PATTERN,
} from '../domain/types.js';
import type {
  AppendBlocksInput,
  ArchiveInput,
  CreateInput,
  NativeCreateFields,
  PageFields,
  PageSnapshot,
  Preconditions,
  SearchInput,
  UpdateInput,
} from '../domain/types.js';
import { astFromBlocks, nodeFromNative } from '../notion/ast.js';
import { renderMarkdown } from '../notion/markdown-codec.js';
import { isPageUnavailable } from '../notion/api-client.js';
import { hasPageProperties } from '../notion/memory-properties.js';
import type { ReconcileStats } from '../notion/block-reconciler.js';
import type { DataSourceRole, SqliteStore } from '../storage/sqlite-store.js';
import { SyncEngine, type SyncApi, type SyncInput } from '../sync/sync-engine.js';

import type { AssetMirrorService } from '../assets/mirror-service.js';
import type { AnalysisService } from '../ai/analysis-service.js';
import type { EmbeddingIndex } from '../search/embedding-index.js';
import type { HybridSearch } from '../search/hybrid-search.js';
import { draftText, findSimilarOrConflicts, type GovernanceInput } from './governance.js';
import { ingestMedia, type IngestMediaInput, type NativeMedia } from './media-ingestion.js';
import { replayResult } from './write-receipt.js';
import { contentProvenance } from '../security/write-provenance.js';
import type { WriteTrust } from '../security/memory-trust.js';

export interface KnowledgeApi extends SyncApi {
  createPage(
    fields: NativeCreateFields & { title: string },
    beforeSend?: () => void,
    onPageCreated?: (pageId: string) => void,
  ): Promise<{ id: string }>;
  updatePage(
    id: string,
    fields: PageFields,
    current?: PageSnapshot,
    beforeSend?: () => void,
  ): Promise<{ id: string; telemetry: ReconcileStats; noChanges?: true }>;
  appendSection(
    parentId: string,
    markdown: string,
    position?: 'end' | { after: string },
    beforeSend?: () => void,
  ): Promise<ReconcileStats>;
  appendMedia?(
    parentId: string,
    media: NativeMedia,
    afterBlockId?: string,
    beforeSend?: () => void,
  ): Promise<string>;
  archivePage(id: string): Promise<{ id: string }>;
}

interface ServiceOptions {
  dataSourceId: string;
  extraDataSourceIds?: readonly string[];
  extraDataSourceRoles?: Readonly<Record<string, DataSourceRole>>;
  rootId?: string;
  enableWrites: boolean;
  assets?: AssetMirrorService;
  analysis?: AnalysisService;
  embeddings?: EmbeddingIndex;
  hybrid?: HybridSearch;
  autoEnrichNotion?: boolean;
}

type Action = 'create' | 'update' | 'append' | 'archive';
interface WriteResult extends Partial<ReconcileStats> {
  action: Action;
  operation_id: string;
  page_id: string;
  cache_refreshed: boolean;
}

function hasExpiredMedia(page: PageSnapshot): boolean {
  return (
    page.source.status === 'active' &&
    page.media_assets.some(
      (asset) =>
        !asset.blob_sha256 &&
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

/** Page mutation and sync share the same per-page gate. Local index reads need no network gate. */
export class KnowledgeService {
  readonly syncEngine: SyncEngine;
  private readonly creating = new Map<string, Promise<unknown>>();
  private readonly dataSourceId: string;

  get writeScope() {
    return { enabled: this.options.enableWrites, dataSourceId: this.dataSourceId };
  }

  constructor(
    private readonly store: SqliteStore,
    private readonly api: KnowledgeApi,
    private readonly options: ServiceOptions,
  ) {
    this.dataSourceId = normalizeId(options.dataSourceId);
    const extraIds = (options.extraDataSourceIds ?? []).map(normalizeId);
    this.store.bind(this.dataSourceId, extraIds, options.extraDataSourceRoles);
    this.store.jobs.recoverWriteRepairs();
    this.syncEngine = new SyncEngine(store, api);
  }

  // A create has no page ID until Notion acknowledges it. Serialize only identical
  // operation IDs so concurrent retries consult the ledger after the first result.
  private async serializeCreate<T>(operationId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.creating.get(operationId) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.creating.set(operationId, run);
    try {
      return await run;
    } finally {
      if (this.creating.get(operationId) === run) this.creating.delete(operationId);
    }
  }

  status() {
    const dataSources = this.store.dataSources();
    return {
      data_source_id: this.dataSourceId,
      root_id: this.options.rootId ?? null,
      writes_enabled: this.options.enableWrites,
      counts: this.store.stats(),
      last_synced_edited_time:
        dataSources.find((source) => source.data_source_id === this.dataSourceId)?.watermark_iso ??
        null,
      data_sources: dataSources,
      sync_jobs: this.store.jobs.counts(),
      knowledge_edges: this.store.graph.count(),
      vault: this.store.assets.metrics(),
      embeddings: this.options.embeddings?.status() ?? this.store.vectors.coverage(null),
      ai_provider: this.options.analysis?.status() ?? {
        status: 'unconfigured',
        vision: false,
        asr: false,
      },
      auto_enrich_notion: this.options.enableWrites && (this.options.autoEnrichNotion ?? false),
    };
  }

  private async fetchBoundPage(id: string, revision: string | null) {
    const cached = this.store.pageFingerprint(id);
    let page: PageSnapshot;
    try {
      page = await this.api.getPage(id, cached ? { sourceId: cached.data_source_id } : {});
    } catch (error) {
      if (isPageUnavailable(error)) this.store.commitSyncRead(id, revision, null);
      throw error;
    }
    if (
      normalizeId(page.source.page_id) !== id ||
      !this.store.isSourceActive(page.source.data_source_id)
    ) {
      throw new Error('Page is outside the bound data source');
    }
    return page;
  }

  async sync(input: SyncInput = {}) {
    const result = await this.syncEngine.sync(input);
    return { ...result, vault: this.store.assets.metrics() };
  }

  private assetMirror(): AssetMirrorService {
    if (!this.options.assets) throw new Error('Asset vault is not configured');
    return this.options.assets;
  }

  async getAsset(input: { asset_id?: string; block_id?: string }) {
    if (!!input.asset_id === !!input.block_id) throw new Error('Provide one asset_id or block_id');
    const item =
      input.asset_id !== undefined
        ? (this.store.assets.getById(input.asset_id) ??
          (NOTION_ID_PATTERN.test(input.asset_id)
            ? this.store.assets.getLocal(input.asset_id)
            : null))
        : this.store.assets.getByBlock(input.block_id!);
    if (!item) throw new Error('Asset does not exist in the active data sources');
    const blob = item.blob_sha256 ? this.store.assets.getBlob(item.blob_sha256) : null;
    const accessUrl = blob ? this.assetMirror().accessUri(blob) : null;
    const notionUrl =
      'https://www.notion.so/' +
      item.page_id.replaceAll('-', '') +
      (item.block_id === null ? '' : '#' + item.block_id.replaceAll('-', ''));
    return {
      ...item,
      sha256: blob?.sha256 ?? ('sha256' in item ? item.sha256 : null),
      byte_size: blob?.byte_size ?? item.byte_size,
      mime_type: blob?.mime_type ?? item.mime_type,
      processing_status: 'processing_status' in item ? item.processing_status : 'mirrored',
      storage_backend: blob?.storage_backend ?? null,
      storage_key: blob?.storage_key ?? null,
      access_url: accessUrl,
      local_path:
        accessUrl && blob?.storage_backend === 'local_fs' ? fileURLToPath(accessUrl) : null,
      notion_url: notionUrl,
    };
  }

  mirrorAssets(input: { asset_id?: string; page_id?: string } = {}) {
    return this.assetMirror().mirrorAssets(input);
  }

  analyzeAssets(input: Parameters<AnalysisService['analyzeAssets']>[0] = {}) {
    if (!this.options.analysis) throw new Error('AI provider is unconfigured');
    return this.options.analysis.analyzeAssets(input);
  }

  getTimeline(input: Parameters<AnalysisService['timeline']>[0]) {
    if (!this.options.analysis) throw new Error('Media analysis service is unavailable');
    return this.options.analysis.timeline(input);
  }

  async ingestMedia(input: IngestMediaInput) {
    if (!this.options.enableWrites) throw new Error('Writes are disabled');
    const id = normalizeId(input.page_id);
    return this.syncEngine.withPage(id, () =>
      ingestMedia(
        input,
        this.store,
        this.assetMirror(),
        (parent, media, after) => {
          if (!this.api.appendMedia)
            throw new DefinitiveWriteError('Notion adapter cannot attach media');
          const check = () => {
            if (this.store.memory.get(id)?.memory_tier === 'core')
              throw new DefinitiveWriteError('External media cannot be attached to a core memory');
          };
          check();
          return this.api.appendMedia(parent, media, after, check);
        },
        async () => {
          const revision = this.store.pageRevision(id);
          const page = await this.preflight(id, input, revision, false);
          await this.api.validateSchema(page.source.data_source_id);
          if (!this.store.isSourceActive(page.source.data_source_id))
            throw new Error('Page is outside the active data sources');
          if (
            page.source.memory_tier === 'core' ||
            this.store.memory.get(id)?.memory_tier === 'core'
          )
            throw new DefinitiveWriteError('External media cannot be attached to a core memory');
          return { page, revision };
        },
        (revision) => this.fetchBoundPage(id, revision),
      ),
    );
  }

  getNeighbors(pageId: string, depth: 1 | 2 = 1) {
    return this.store.graph.neighbors(normalizeId(pageId), depth);
  }

  search(input: SearchInput) {
    if (this.options.hybrid) return this.options.hybrid.search(input);
    if (input.mode === 'semantic')
      throw new Error('Semantic search requires configured embeddings');
    return this.store.search(input);
  }

  indexEmbeddings(input: { page_id?: string; data_source_id?: string } = {}) {
    if (!this.options.embeddings) throw new Error('Embedding provider is unconfigured');
    return this.options.embeddings.index(input);
  }

  findSimilarOrConflicts(input: GovernanceInput) {
    return findSimilarOrConflicts(input, this.store, (query) => this.search(query));
  }

  private usableCachedPage(id: string) {
    const page = this.store.getPage(id);
    if (page?.source.status === 'archived')
      throw new Error('Page is archived or no longer accessible');
    return page && !hasExpiredMedia(page) ? page : null;
  }

  async getPage(pageId: string) {
    const id = normalizeId(pageId);
    const cached = this.usableCachedPage(id);
    if (cached) return describePage(cached);
    return this.syncEngine.withPage(id, async () => {
      const existing = this.usableCachedPage(id);
      if (existing) return describePage(existing);
      const revision = this.store.pageRevision(id);
      const page = await this.fetchBoundPage(id, revision);
      if (hasExpiredMedia(page))
        throw new Error('Notion returned an expired media URL. Retry the page read.');
      const archived = page.source.status === 'archived';
      this.store.commitSyncRead(id, revision, archived ? null : page);
      const latest = this.usableCachedPage(id);
      if (latest) return describePage(latest);
      if (archived) throw new Error('Page is archived or no longer accessible');
      throw new Error('The cached page changed during refresh. Retry the page read.');
    });
  }

  async createPage(
    input: CreateInput,
    options: {
      origin?: 'memory' | 'capture';
      beforeDispatch?: () => void;
      writeTrust?: WriteTrust;
    } = {},
  ) {
    validateContent(input);
    const { dedup_check, ...fields } = input;
    return this.write(
      'create',
      input,
      async (_, beforeDispatch) => {
        // Record the parent before deep block appends. Existing adapters may first
        // report the page ID in their final response.
        let observed: string | undefined;
        const observe = (pageId: string) => {
          const id = normalizeId(pageId);
          if (observed === id) return;
          if (observed) throw new Error('Create response identifies two different pages');
          this.store.observeCreatedPage(input.operation_id, id);
          observed = id;
        };
        const result = await this.api.createPage(
          options.origin === 'capture'
            ? { ...fields, memory_tier: 'episodic', epistemic_status: 'episode' }
            : options.origin === 'memory'
              ? { ...fields, allowMissingEmptyScope: true }
              : fields,
          beforeDispatch,
          observe,
        );
        observe(result.id);
        return result;
      },
      dedup_check
        ? async () => {
            const matches = await this.findSimilarOrConflicts({
              text: draftText(fields),
              ...(fields.scope === undefined ? {} : { scope: fields.scope }),
            });
            return matches.length
              ? {
                  created: false as const,
                  operation_id: normalizeId(input.operation_id),
                  similar_or_conflicts: matches,
                }
              : null;
          }
        : undefined,
      options.origin === 'capture' ? 'episodic' : undefined,
      options.origin === 'capture' ? 'external_untrusted' : options.writeTrust,
      options.beforeDispatch,
    );
  }

  async updatePage(
    input: UpdateInput,
    options: { beforeDispatch?: () => void; writeTrust?: WriteTrust } = {},
  ) {
    validateContent(input);
    if (!hasPageProperties(input) && input.markdown === undefined && !input.blocks?.length) {
      throw new Error('Update requires at least one page property or block');
    }
    const id = normalizeId(input.page_id);
    return this.write(
      'update',
      { ...input, page_id: id },
      (current, beforeDispatch) => this.api.updatePage(id, input, current, beforeDispatch),
      undefined,
      undefined,
      options.writeTrust,
      options.beforeDispatch,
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
    return this.write('append', normalized, async (current, beforeDispatch) => {
      const { parent, position } = appendDestination(current!, normalized.target_block_id);
      const telemetry = await this.api.appendSection(
        parent,
        input.markdown,
        position,
        beforeDispatch,
      );
      return { id, telemetry };
    });
  }

  archivePage(input: ArchiveInput) {
    const id = normalizeId(input.page_id);
    return this.write('archive', { ...input, page_id: id }, () => this.api.archivePage(id));
  }

  private async preflight(
    id: string,
    input: Preconditions,
    revision: string | null,
    requireVersion = true,
  ) {
    if (requireVersion && !input.expected_last_edited_time && !input.expected_content_hash) {
      throw new DefinitiveWriteError('Provide expected_last_edited_time or expected_content_hash');
    }
    const page = await this.fetchBoundPage(id, revision);
    const { source } = page;
    if (source.status !== 'active') {
      this.store.commitSyncRead(id, revision, null);
      throw new DefinitiveWriteError('Page is archived');
    }
    if (
      input.expected_last_edited_time &&
      Date.parse(source.last_edited_time) !== Date.parse(input.expected_last_edited_time)
    ) {
      throw new PageVersionConflictError('Conflict: last_edited_time changed');
    }
    if (
      input.expected_content_hash &&
      source.content_hash.toLowerCase() !== input.expected_content_hash.toLowerCase()
    ) {
      throw new PageVersionConflictError('Conflict: content_hash changed');
    }
    return page;
  }

  private async write<T = never>(
    action: Action,
    input: CreateInput | UpdateInput | ArchiveInput | AppendBlocksInput,
    mutate: (
      current: PageSnapshot | undefined,
      beforeDispatch: () => void,
    ) => Promise<{ id: string; telemetry?: ReconcileStats; noChanges?: true }>,
    preCreateCheck?: () => Promise<T | null>,
    captureTier?: 'episodic',
    suppliedTrust?: WriteTrust,
    guard?: () => void,
  ): Promise<WriteResult | T> {
    if (!this.options.enableWrites) throw new Error('Writes are disabled');
    const operationId = normalizeId(input.operation_id);
    const target = 'page_id' in input ? input.page_id : null;
    const fields: PageFields = action === 'archive' ? {} : (input as PageFields);
    const classify = contentProvenance(fields);
    const currentTrust = (): WriteTrust =>
      suppliedTrust === 'external_untrusted' ? 'external_untrusted' : classify(this.store);
    const hash = canonicalHash({ ...input, action, operation_id: operationId });
    const execute = async () => {
      const trust = currentTrust();
      const { fresh, operation } = this.store.claimOperation(
        operationId,
        hash,
        action === 'append' ? 'update' : action,
        target,
        trust,
      );
      if (!fresh) {
        const receipt = replayResult<WriteResult>(operation);
        if (action === 'create' && !receipt.cache_refreshed) this.store.jobs.recoverWriteRepairs();
        return receipt;
      }
      const recordFailure = (error: unknown) => {
        this.store.settleOperation(operationId, 'failed', {
          message: error instanceof Error ? error.message : 'Write failed',
        });
      };
      let current: PageSnapshot | undefined;
      let guardedRevision: string | null = null;
      try {
        if ('page_id' in input) {
          guardedRevision = this.store.pageRevision(input.page_id);
          current = await this.preflight(input.page_id, input, guardedRevision);
        }
        const owner = current?.source.data_source_id ?? this.dataSourceId;
        await this.api.validateSchema(owner);
        if (!this.store.isSourceActive(owner))
          throw new DefinitiveWriteError('Page is outside the active data sources');
        if (preCreateCheck) {
          const review = await preCreateCheck();
          if (review !== null) {
            this.store.releaseUnsentOperation(operationId, hash);
            return review;
          }
          if (!this.store.isSourceActive(owner))
            throw new DefinitiveWriteError('Page is outside the active data sources');
        }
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
        const beforeDispatch = () => {
          const prior = target ? this.store.memory.get(target) : null;
          const core =
            fields.memory_tier === undefined
              ? prior?.memory_tier === 'core' || current?.source.memory_tier === 'core'
              : fields.memory_tier === 'core';
          if (action !== 'archive' && core) {
            if (trust === 'external_untrusted' || prior?.trust_tier === 'external_untrusted')
              throw new DefinitiveWriteError(
                'External material cannot be written into a core memory',
              );
            if (current && (!prior || current.source.content_hash !== prior.content_hash))
              throw new PageVersionConflictError(
                'Sync the current page edition before changing a core memory',
              );
          }
          if (trust !== 'external_untrusted' && currentTrust() === 'external_untrusted')
            throw new PageVersionConflictError(
              'Referenced memory provenance changed before dispatch',
            );
          guard?.();
        };
        beforeDispatch();
        const response = await mutate(current, beforeDispatch);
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
        ...(captureTier ? { capture_tier: captureTier } : {}),
        ...telemetry,
      };
      try {
        const refresh = async () => {
          if (action === 'archive')
            return this.store.commitSyncRead(id, guardedRevision, null).applied;
          if (confirmedSnapshot)
            return this.store.commitSyncRead(
              id,
              guardedRevision,
              confirmedSnapshot,
              undefined,
              operationId,
            ).applied;
          const revision = this.store.pageRevision(id);
          const page = await this.fetchBoundPage(id, revision);
          return this.store.commitSyncRead(id, revision, page, undefined, operationId).applied;
        };
        result.cache_refreshed =
          action === 'create' ? await this.syncEngine.withPage(id, refresh) : await refresh();
      } catch {
        // The remote operation has succeeded. Cache repair must never replay a mutation.
        result.cache_refreshed = false;
      }
      const repairSource =
        action === 'create' && !result.cache_refreshed ? this.dataSourceId : undefined;
      this.store.settleOperation(operationId, 'completed', result, id, repairSource);
      if (repairSource) this.store.jobs.recoverWriteRepairs();
      return result;
    };
    return target === null
      ? this.serializeCreate(operationId, execute)
      : this.syncEngine.withPage(target, execute);
  }
}
