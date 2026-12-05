import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  normalizeId,
  OperationConflictError,
  type Block,
  type PageSnapshot,
  type SearchInput,
  type Source,
} from '../domain/types.js';
import { propertiesHash } from '../notion/block-mapper.js';
import { clearedMemoryProperties, readMemoryProperties } from '../notion/memory-properties.js';
import { headingPaths } from '../notion/block-index.js';
import { ensureSourceScope } from './source-scope.js';
import { initialize } from './schema.js';
import { transaction } from './transaction.js';
import { KnowledgeGraph } from './knowledge-graph.js';
import { AssetStore, type StoredAsset, type AssetAttachment } from './asset-store.js';
import { SyncJobs } from './sync-jobs.js';
import { searchable } from './segmenter.js';
import { ContentChunks } from './content-chunks.js';
import { PerceptionStore } from './perception-store.js';
import { RetrievalStore } from './retrieval.js';
import { VectorStore } from '../search/vector-store.js';
import { MemoryStore } from './memory-store.js';
import { MemoryOperations } from './memory-operations.js';
import { ConsolidationStore } from './memory-consolidation-store.js';
import { DisclosureStore } from './disclosure-store.js';
import { ProspectiveStore } from './prospective-store.js';
import { MemoryTrust, type PriorTrust, type WriteTrust } from '../security/memory-trust.js';

export type DataSourceRole = 'sources' | 'notes' | 'entities' | 'general';
export interface DataSourceRecord {
  data_source_id: string;
  role: DataSourceRole;
  watermark_iso: string | null;
  watermark_page_ids: string[];
  last_full_reconcile_at: string | null;
  schema_hash: string | null;
}

type Checkpoint = Partial<Omit<DataSourceRecord, 'data_source_id' | 'role'>>;
type SourceRow = Omit<Source, 'tags' | 'raw_properties'> & {
  tags_json: string;
  raw_properties_json: string;
  properties_hash: string;
};
type BlockRow = Omit<Block, 'rich_metadata'> & { rich_metadata_json: string };
type Action = 'create' | 'update' | 'archive';
interface Operation {
  request_hash: string;
  state: 'pending' | 'completed' | 'failed';
  result_json: string | null;
  action: Action;
  target_page_id: string | null;
  write_trust?: WriteTrust | null;
}

function upsertSql(table: string, columns: string[]): string {
  const fields = columns.slice(1);
  return `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?')})
    ON CONFLICT(${columns[0]}) DO UPDATE SET ${fields.map((k) => k + '=excluded.' + k)}
    WHERE (${fields}) IS NOT (${fields.map((k) => 'excluded.' + k)})`;
}

// SQL identifiers are declared here; only values from Notion are bound at runtime.
const sourceColumns = [
  'page_id',
  'data_source_id',
  'title',
  'kind',
  'scope',
  'tags_json',
  'source_url',
  'status',
  'last_edited_time',
  'content_hash',
  'synced_at',
  'raw_properties_json',
  'properties_hash',
];
const saveSource = upsertSql('sources', sourceColumns);
const nativeSourceFields = sourceColumns.map((column) => 's.' + column).join(',');
const saveBlock = upsertSql('blocks', [
  'block_id',
  'page_id',
  'parent_block_id',
  'position',
  'block_type',
  'plain_text',
  'markdown_fragment',
  'rich_metadata_json',
  'last_edited_time',
]);
export class SqliteStore {
  private readonly db: DatabaseSync;
  readonly graph: KnowledgeGraph;
  readonly jobs: SyncJobs;
  readonly assets: AssetStore;
  readonly perception: PerceptionStore;
  readonly retrieval: RetrievalStore;
  readonly vectors: VectorStore;
  readonly memory: MemoryStore;
  readonly memoryOperations: MemoryOperations;
  readonly consolidation: ConsolidationStore;
  readonly disclosure: DisclosureStore;
  readonly prospective: ProspectiveStore;
  private readonly chunks: ContentChunks;
  private readonly trust: MemoryTrust;
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: string, options: { mirrorExternalMedia?: boolean } = {}) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.db = new DatabaseSync(path);
    try {
      initialize(this.db);
      this.trust = new MemoryTrust(this.db);
      ensureSourceScope(this.db);
      this.graph = new KnowledgeGraph(this.db);
      this.memory = new MemoryStore(this.db);
      this.memoryOperations = new MemoryOperations(this.db);
      this.consolidation = new ConsolidationStore(this.db);
      this.disclosure = new DisclosureStore(this.db, (id) => this.readPageBlocks(id));
      this.prospective = new ProspectiveStore(this.db);
      const mirrorExternalMedia = options.mirrorExternalMedia ?? true;
      this.jobs = new SyncJobs(this.db, Date.now, { mirrorExternalMedia });
      this.chunks = new ContentChunks(this.db);
      this.perception = new PerceptionStore(this.db);
      this.retrieval = new RetrievalStore(this.db);
      this.vectors = new VectorStore(this.db);
      this.assets = new AssetStore(this.db, this.jobs, mirrorExternalMedia, this.perception);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private stmt(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  close(): void {
    this.db.close();
  }

  getState(key: string): string | null {
    const row = this.stmt('SELECT value FROM sync_state WHERE key=?').get(key);
    return row ? String(row.value) : null;
  }

  setState(key: string, value: string): void {
    this.stmt(
      'INSERT INTO sync_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(key, value);
  }

  /** The oldest complete scan among bound sources; new sources and an empty cache need a refresh. */
  lastContentSyncAt(): string | null {
    const row = this.stmt(
      `SELECT min(coalesce(scan.value,'')) AS synced_at
       FROM active_data_sources d
       LEFT JOIN sync_state scan ON scan.key='last_content_sync_at:' || d.data_source_id
       WHERE EXISTS(SELECT 1 FROM sources JOIN active_data_sources USING(data_source_id)
                    WHERE status='active')`,
    ).get();
    return row?.synced_at ? String(row.synced_at) : null;
  }

  /** Restrict this connection's reads without changing the shared registry or pruning pages. */
  selectSources(primaryId: string, extras: readonly string[] = []): void {
    const primary = normalizeId(primaryId);
    this.selectSourceIds(primary, new Set([primary, ...extras.map(normalizeId)]));
  }

  private selectSourceIds(primary: string, ids: Iterable<string>): void {
    const bound = this.getState('data_source_id');
    if (bound !== null && bound !== primary)
      throw new Error('Cache is bound to a different Notion data source.');
    this.db.exec('DELETE FROM connection_source_ids');
    const allow = this.stmt('INSERT INTO connection_source_ids(data_source_id) VALUES (?)');
    for (const id of ids) allow.run(id);
  }

  tierCounts() {
    const counts = { core: 0, semantic: 0, procedural: 0, episodic: 0 };
    for (const row of this.stmt(
      `SELECT memory_tier, count(*) AS pages FROM sources JOIN active_data_sources USING(data_source_id)
       WHERE status='active' GROUP BY memory_tier`,
    ).all()) {
      counts[row.memory_tier as keyof typeof counts] = Number(row.pages);
    }
    return counts;
  }

  cacheHealth() {
    return {
      schema_version: Number(this.stmt('PRAGMA user_version').get()!.user_version),
      quick_check: this.stmt('PRAGMA quick_check(1)').get()!.quick_check as string,
    };
  }

  private registerSelectedSources(
    primaryId: string,
    extras: readonly string[],
    roles: Readonly<Record<string, DataSourceRole>>,
    updateRoles: boolean,
  ): void {
    const primary = normalizeId(primaryId);
    const selected = new Map<string, DataSourceRole>();
    for (const extra of extras) {
      const id = normalizeId(extra);
      selected.set(id, roles[id] ?? 'general');
    }
    selected.set(primary, 'sources');
    this.selectSourceIds(primary, selected.keys());
    if (this.getState('data_source_id') === null) this.setState('data_source_id', primary);
    const register = this.stmt(`INSERT INTO data_sources(data_source_id,role) VALUES(?,?)
      ON CONFLICT(data_source_id) DO UPDATE SET role=excluded.role,enabled=1
      WHERE enabled=0 OR (? AND role<>excluded.role)`);
    for (const [id, role] of selected) register.run(id, role, Number(updateRoles));
  }

  /** Add any missing sources for a scoped refresh while preserving other connections' inventories. */
  ensureSources(
    primaryId: string,
    extras: readonly string[] = [],
    roles: Readonly<Record<string, DataSourceRole>> = {},
  ): void {
    transaction(this.db, () => this.registerSelectedSources(primaryId, extras, roles, false));
  }

  bind(
    primaryId: string,
    extras: readonly string[] = [],
    roles: Readonly<Record<string, DataSourceRole>> = {},
  ): void {
    transaction(this.db, () => {
      this.registerSelectedSources(primaryId, extras, roles, true);
      // A removed source can lose permissions while offline. Re-enabling it starts a fresh inventory.
      const removed = this.stmt(
        'SELECT data_source_id FROM data_sources WHERE enabled=1 AND data_source_id NOT IN (SELECT data_source_id FROM connection_source_ids)',
      ).all();
      for (const row of removed) {
        const id = String(row.data_source_id);
        this.stmt('DELETE FROM sync_state WHERE key=?').run('last_content_sync_at:' + id);
        this.stmt(
          "DELETE FROM content_chunks WHERE page_id IN(SELECT page_id FROM sources WHERE data_source_id=? AND status='active')",
        ).run(id);
        this.stmt(
          "UPDATE sources SET status='archived',sync_revision=sync_revision+1 WHERE data_source_id=? AND status='active'",
        ).run(id);
        this.stmt(
          "UPDATE data_sources SET enabled=0,watermark_iso=NULL,watermark_page_ids_json='[]',schema_hash=NULL,last_full_reconcile_at=NULL WHERE data_source_id=?",
        ).run(id);
      }
      this.assets.configurePolicy();
    });
  }

  isSourceActive(sourceId: string): boolean {
    return (
      this.stmt('SELECT 1 FROM active_data_sources WHERE data_source_id=?').get(
        normalizeId(sourceId),
      ) !== undefined
    );
  }

  dataSources(): DataSourceRecord[] {
    const rows = this.stmt(
      `SELECT data_source_id,role,watermark_iso,watermark_page_ids_json,last_full_reconcile_at,schema_hash
      FROM active_data_sources ORDER BY data_source_id<>(SELECT value FROM sync_state WHERE key='data_source_id'),data_source_id`,
    ).all();
    return rows.map(({ watermark_page_ids_json, ...row }) => ({
      ...(row as unknown as Omit<DataSourceRecord, 'watermark_page_ids'>),
      watermark_page_ids: JSON.parse(String(watermark_page_ids_json)) as string[],
    }));
  }

  pageFingerprint(pageId: string):
    | (Pick<Source, 'data_source_id' | 'status' | 'last_edited_time'> & {
        properties_hash: string;
        revision: string;
      })
    | null {
    const row = this.stmt(
      `SELECT s.data_source_id,s.status,s.last_edited_time,CASE WHEN s.trust_provisional=1 THEN '' ELSE s.properties_hash END AS properties_hash,s.sync_revision
      FROM sources s JOIN active_data_sources d USING(data_source_id) WHERE page_id=? AND d.enabled=1`,
    ).get(normalizeId(pageId));
    return row
      ? {
          data_source_id: String(row.data_source_id),
          status: row.status as Source['status'],
          last_edited_time: String(row.last_edited_time),
          properties_hash: String(row.properties_hash),
          revision: String(row.sync_revision),
        }
      : null;
  }

  /** Includes missing-page observations so a delayed first fetch cannot resurrect a later verified 404. */
  pageRevision(id: string): string | null {
    const pageId = normalizeId(id);
    const row = this.stmt(
      `SELECT coalesce((SELECT CAST(s.sync_revision AS TEXT) FROM sources s
      JOIN active_data_sources USING(data_source_id) WHERE page_id=?), (SELECT value FROM sync_state WHERE key=?)) AS revision`,
    ).get(pageId, 'missing_page:' + pageId)!;
    return row.revision === null ? null : String(row.revision);
  }

  activeInventory(sourceId: string): Map<string, string> {
    const rows = this.stmt(
      `SELECT page_id, sync_revision AS revision
      FROM sources JOIN active_data_sources USING(data_source_id) WHERE data_source_id=? AND enabled=1 AND status='active'`,
    ).all(normalizeId(sourceId));
    return new Map(rows.map((row) => [String(row.page_id), String(row.revision)]));
  }

  upsertPage(page: PageSnapshot): number {
    return transaction(this.db, () => this.storePage(page));
  }

  /** Commit only if no other writer published a newer page or tombstone during the HTTP read. */
  commitSyncRead(
    id: string,
    expectedRevision: string | null,
    snapshot: PageSnapshot | null,
    attachment?: AssetAttachment,
    writeOperationId?: string,
    afterSnapshot?: () => void,
  ): { applied: boolean; archived: number; edges: number } {
    const pageId = normalizeId(id);
    if (snapshot && normalizeId(snapshot.source.page_id) !== pageId)
      throw new Error('Snapshot page ID does not match sync target.');
    return transaction(this.db, () => {
      if (this.pageRevision(pageId) !== expectedRevision) {
        return { applied: false, archived: 0, edges: 0 };
      }
      if (snapshot && expectedRevision !== null) {
        const previous = this.stmt('SELECT last_edited_time FROM sources WHERE page_id=?').get(
          pageId,
        );
        if (
          previous &&
          Date.parse(snapshot.source.last_edited_time) <
            Date.parse(String(previous.last_edited_time))
        )
          return { applied: false, archived: 0, edges: 0 };
      }
      if (snapshot) {
        const edges = this.storePage(snapshot, attachment, writeOperationId);
        afterSnapshot?.();
        return { applied: true, archived: 0, edges };
      }
      const archived = this.archive(pageId);
      if (!archived) {
        // A second 404 also advances the fence while an older restoration request is in flight.
        const bumped = this.stmt(
          `UPDATE sources SET sync_revision=sync_revision+1
          WHERE page_id=? AND data_source_id IN (SELECT data_source_id FROM active_data_sources)`,
        ).run(pageId).changes;
        if (!bumped)
          this.stmt(
            `INSERT INTO sync_state(key,value) VALUES(?,'missing:' || lower(hex(randomblob(16))))
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          ).run('missing_page:' + pageId);
      }
      return { applied: true, archived, edges: 0 };
    });
  }

  private storePage(
    page: PageSnapshot,
    attachment?: AssetAttachment,
    writeOperationId?: string,
  ): number {
    const source = page.source;
    const pageId = normalizeId(source.page_id);
    const sourceId = normalizeId(source.data_source_id);
    const paths = headingPaths(page.blocks);
    const previous = this.stmt(
      'SELECT s.status,s.raw_properties_json,s.content_hash,s.last_edited_time,s.trust_tier,s.trust_provisional FROM sources s JOIN active_data_sources d USING(data_source_id) WHERE s.page_id=?',
    ).get(pageId) as (PriorTrust & { status: string; raw_properties_json: string }) | undefined;
    const restored = previous?.status === 'archived';
    const propertiesJson = JSON.stringify(source.raw_properties);
    // Standalone imports can initialize an empty cache from their first page.
    if (this.getState('data_source_id') === null) {
      this.setState('data_source_id', sourceId);
      this.stmt("INSERT INTO data_sources(data_source_id,role) VALUES(?,'sources')").run(sourceId);
    }
    if (!this.stmt('SELECT 1 FROM active_data_sources WHERE data_source_id=?').get(sourceId)) {
      throw new Error('Page belongs to an unregistered Notion data source.');
    }
    this.stmt('DELETE FROM sync_state WHERE key=?').run('missing_page:' + pageId);
    this.stmt(saveSource).run(
      pageId,
      sourceId,
      source.title,
      source.kind,
      source.scope,
      JSON.stringify(source.tags),
      source.source_url,
      source.status,
      source.last_edited_time,
      source.content_hash,
      source.synced_at,
      propertiesJson,
      page.listing_properties_hash ?? propertiesHash(source.raw_properties),
    );
    const tier = this.trust.apply(page, previous, writeOperationId);
    this.memory.syncSource(
      pageId,
      source.kind,
      source.last_edited_time,
      source.synced_at,
      {
        ...source,
        ...(tier === 'external_untrusted' && source.memory_tier === 'core'
          ? { memory_tier: 'semantic' }
          : {}),
        ...(tier === 'human_verified' ? { confidence: 1 } : {}),
      },
      source.created_time,
      previous && previous.raw_properties_json !== propertiesJson
        ? clearedMemoryProperties(
            JSON.parse(String(previous.raw_properties_json)),
            source.raw_properties,
          )
        : [],
    );
    this.stmt('UPDATE sources SET sync_revision=sync_revision+1 WHERE page_id=?').run(pageId);
    this.chunks.text(pageId, null, '[]', source.title, {
      title: searchable(source.title),
      tags: searchable(source.tags.join(' ')),
      content: '',
    });
    // A block move cascades its old asset row. Snapshot eligible enrichment before transferring ownership.
    const incomingIds = JSON.stringify([...paths.keys()]);
    const displacedPages = new Set<string>();
    const movedMedia = this.stmt(
      `SELECT m.* FROM media_assets m JOIN sources USING(page_id)
      JOIN active_data_sources USING(data_source_id) WHERE m.page_id<>?
      AND m.block_id IN(SELECT value FROM json_each(?))`,
    ).all(pageId, incomingIds) as unknown as StoredAsset[];
    for (const block of page.blocks) {
      const id = normalizeId(block.block_id);
      if (normalizeId(block.page_id) !== pageId) throw new Error('Block belongs to another page.');
      const parent = block.parent_block_id === null ? null : normalizeId(block.parent_block_id);
      // A block moved between pages may still have cached assets on the previous page.
      const displaced = this.stmt(
        'DELETE FROM blocks WHERE block_id=? AND page_id<>? RETURNING page_id',
      ).get(id, pageId);
      if (displaced) {
        displacedPages.add(String(displaced.page_id));
        this.stmt('UPDATE sources SET sync_revision=sync_revision+1 WHERE page_id=?').run(
          displaced.page_id!,
        );
      }
      this.stmt(saveBlock).run(
        id,
        pageId,
        parent,
        block.position,
        block.block_type,
        block.plain_text,
        block.markdown_fragment,
        JSON.stringify({ native: block.rich_metadata, heading_path: paths.get(id)! }),
        block.last_edited_time,
      );
    }
    const previousMedia = this.getMedia(pageId);
    const oldAssets = new Map(
      [...movedMedia, ...previousMedia].map((asset) => [asset.block_id, asset]),
    );
    const mediaForBlock = new Map<string, StoredAsset>();
    const assetIds = new Set<string>();
    const mediaBlocks = new Set<string>();
    for (const item of page.media_assets) {
      const blockId = normalizeId(item.block_id);
      if (normalizeId(item.page_id) !== pageId || !paths.has(blockId) || mediaBlocks.has(blockId))
        throw new Error('Invalid or duplicate media in page snapshot.');
      mediaBlocks.add(blockId);
      const asset = this.assets.saveBinding(
        item,
        oldAssets.get(blockId),
        source.status === 'active',
        attachment?.block_id === blockId ? attachment : undefined,
        restored,
      );
      if (assetIds.has(asset.asset_id))
        throw new Error('Duplicate media asset ID in page snapshot');
      assetIds.add(asset.asset_id);
      mediaForBlock.set(blockId, asset);
    }
    if (attachment && !mediaBlocks.has(attachment.block_id))
      throw new Error('Attached media block is missing from the page snapshot');
    for (const asset of previousMedia) {
      if (!assetIds.has(asset.asset_id)) {
        this.stmt('DELETE FROM media_assets WHERE asset_id=?').run(asset.asset_id);
        this.assets.retireBlock(asset.block_id);
      }
    }
    for (const { block_id } of this.stmt('SELECT block_id FROM blocks WHERE page_id=?').all(
      pageId,
    )) {
      if (!paths.has(String(block_id)))
        this.stmt('DELETE FROM blocks WHERE block_id=?').run(block_id!);
    }
    for (const block of page.blocks) {
      const id = normalizeId(block.block_id);
      const asset = mediaForBlock.get(id);
      const text = [block.plain_text, asset?.transcript_or_ocr].filter(Boolean).join(' ');
      const path = JSON.stringify(paths.get(id)!);
      this.chunks.text(pageId, id, path, text, {
        title: '',
        tags: '',
        content: searchable(
          [block.plain_text, asset?.modality, asset?.transcript_or_ocr].filter(Boolean).join(' '),
        ),
      });
      if (asset) {
        const changedPath = this.stmt(
          'UPDATE content_chunks SET heading_path=? WHERE block_id=? AND asset_id IS NOT NULL AND heading_path<>?',
        ).run(path, id, path).changes;
        if (changedPath)
          this.stmt(
            'UPDATE search_chunks SET heading=? WHERE chunk_id IN (SELECT chunk_id FROM content_chunks WHERE block_id=? AND asset_id IS NOT NULL)',
          ).run(searchable(paths.get(id)!.join(' ')), id);
      }
    }
    if (source.status === 'archived')
      this.stmt('DELETE FROM content_chunks WHERE page_id=?').run(pageId);
    for (const id of displacedPages) this.disclosure.refreshPage(id);
    this.disclosure.refreshPage(pageId);
    return this.graph.replacePage(pageId, source.raw_properties, page.blocks);
  }

  private getMedia(id: string): StoredAsset[] {
    return this.stmt('SELECT * FROM media_assets WHERE page_id=? ORDER BY block_id,asset_id').all(
      id,
    ) as unknown as StoredAsset[];
  }

  getPage(id: string): PageSnapshot | null {
    if (this.db.isTransaction) return this.readPage(normalizeId(id));
    return transaction(this.db, () => this.readPage(normalizeId(id)), 'read');
  }

  private readPage(pageId: string): PageSnapshot | null {
    const row = this.stmt(
      'SELECT ' +
        nativeSourceFields +
        ' FROM sources s JOIN active_data_sources d USING(data_source_id) WHERE page_id=? AND d.enabled=1',
    ).get(pageId) as unknown as SourceRow | undefined;
    if (!row) return null;
    const { tags_json, raw_properties_json, properties_hash: _fingerprint, ...data } = row;
    const properties = JSON.parse(raw_properties_json) as Source['raw_properties'];
    const source = {
      ...data,
      ...readMemoryProperties(properties),
      tags: JSON.parse(tags_json) as string[],
      raw_properties: properties,
    };
    return {
      source,
      blocks: this.readPageBlocks(pageId),
      media_assets: this.getMedia(pageId).map((asset) => ({ ...asset })),
    };
  }

  private readPageBlocks(pageId: string): Block[] {
    const blockRows = this.stmt(
      'SELECT * FROM blocks WHERE page_id=? ORDER BY position,block_id',
    ).all(pageId) as unknown as BlockRow[];
    const children = new Map<string | null, Block[]>();
    for (const { rich_metadata_json, ...fields } of blockRows) {
      const block = {
        ...fields,
        rich_metadata: JSON.parse(rich_metadata_json).native as Block['rich_metadata'],
      };
      const siblings = children.get(block.parent_block_id) ?? [];
      siblings.push(block);
      children.set(block.parent_block_id, siblings);
    }
    const blocks: Block[] = [];
    const stack = [...(children.get(null) ?? [])].reverse();
    while (stack.length) {
      const block = stack.pop()!;
      blocks.push(block);
      const nested = children.get(block.block_id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push(nested[i]!);
    }
    return blocks;
  }

  hasActivePages(): boolean {
    return !!this.stmt(
      "SELECT 1 FROM sources JOIN active_data_sources USING(data_source_id) WHERE status='active' LIMIT 1",
    ).get();
  }

  stats() {
    const row = this.stmt(
      `SELECT
      (SELECT count(*) FROM sources JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS sources,
      (SELECT count(*) FROM blocks JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS blocks,
      (SELECT count(*) FROM search_chunks c JOIN chunks_fts_docsize d ON d.id=c.rowid
        JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS fts_chunks,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS media_assets,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active' AND processing_status='pending_mirror' AND mirror_eligible=1) AS pending_media`,
    ).get()!;
    return {
      sources: Number(row.sources),
      blocks: Number(row.blocks),
      fts_chunks: Number(row.fts_chunks),
      media_assets: Number(row.media_assets),
      pending_media: Number(row.pending_media),
    };
  }

  private archive(id: string, expectedSourceId?: string, revision?: string): number {
    const changed = this.stmt(
      `UPDATE sources SET status='archived',sync_revision=sync_revision+1 WHERE page_id=? AND status='active'
      AND (? IS NULL OR data_source_id=?) AND (? IS NULL OR sync_revision=?) AND data_source_id IN(SELECT data_source_id FROM active_data_sources)`,
    ).run(
      id,
      expectedSourceId ?? null,
      expectedSourceId ?? null,
      revision ?? null,
      revision ?? null,
    ).changes;
    if (changed) {
      this.stmt('DELETE FROM content_chunks WHERE page_id=?').run(id);
      this.assets.archivePage(id);
    }
    return Number(changed);
  }

  markArchived(id: string, expectedSourceId?: string): number {
    return transaction(this.db, () =>
      this.archive(normalizeId(id), expectedSourceId && normalizeId(expectedSourceId)),
    );
  }

  /** Publish the checkpoint and apply tombstones only after the remote inventory was complete. */
  finishSync(
    sourceId: string,
    checkpoint: Checkpoint,
    seen?: ReadonlySet<string>,
    candidates?: ReadonlyMap<string, string>,
  ): number {
    const id = normalizeId(sourceId);
    return transaction(this.db, () => {
      const previous = this.stmt(
        'SELECT watermark_iso,watermark_page_ids_json,last_full_reconcile_at FROM active_data_sources WHERE data_source_id=?',
      ).get(id);
      if (!previous) throw new Error('Unregistered Notion data source.');
      let archived = 0;
      if (seen !== undefined) {
        const inventory = new Set(Array.from(seen, normalizeId));
        for (const [pageId, revision] of candidates ?? this.activeInventory(id)) {
          if (!inventory.has(pageId)) archived += this.archive(pageId, id, revision);
        }
      }

      const oldWatermark = previous.watermark_iso as string | null;
      const watermark = checkpoint.watermark_iso ?? oldWatermark;
      const advances = watermark !== null && (oldWatermark === null || watermark > oldWatermark);
      const ties = new Set<string>(
        advances ? [] : JSON.parse(String(previous.watermark_page_ids_json)),
      );
      if (advances || watermark === oldWatermark) {
        for (const pageId of checkpoint.watermark_page_ids ?? []) ties.add(normalizeId(pageId));
      }
      this.stmt(
        `UPDATE data_sources SET watermark_iso=?, watermark_page_ids_json=?,
        schema_hash=coalesce(?,schema_hash),
        last_full_reconcile_at=CASE WHEN last_full_reconcile_at IS NULL OR last_full_reconcile_at < ?
           THEN coalesce(?,last_full_reconcile_at) ELSE last_full_reconcile_at END
        WHERE data_source_id=?`,
      ).run(
        advances ? watermark : oldWatermark,
        JSON.stringify([...ties].sort()),
        checkpoint.schema_hash ?? null,
        checkpoint.last_full_reconcile_at ?? null,
        checkpoint.last_full_reconcile_at ?? null,
        id,
      );
      // Content scans publish a watermark (possibly null for an empty source) only on convergence.
      if (checkpoint.watermark_iso !== undefined)
        this.setState('last_content_sync_at:' + id, new Date().toISOString());
      return archived;
    });
  }

  search(input: SearchInput) {
    return this.retrieval.lexical(input, Math.min(100, input.limit ?? 20));
  }

  claimOperation(
    id: string,
    hash: string,
    action: Action,
    target: string | null,
    writeTrust?: WriteTrust,
  ): { fresh: boolean; operation: Operation } {
    const op = normalizeId(id);
    const page = target === null ? null : normalizeId(target);
    return transaction(this.db, () => {
      const now = new Date().toISOString();
      const fresh =
        this.stmt(
          `INSERT INTO write_operations(operation_id,request_hash,action,target_page_id,state,created_at,updated_at,write_trust)
        VALUES (?,?,?,?,'pending',?,?,?) ON CONFLICT(operation_id) DO NOTHING`,
        ).run(op, hash, action, page, now, now, writeTrust ?? null).changes === 1;
      const operation = this.stmt(
        'SELECT request_hash,action,target_page_id,state,result_json,write_trust FROM write_operations WHERE operation_id=?',
      ).get(op) as unknown as Operation;
      if (
        operation.request_hash !== hash ||
        operation.action !== action ||
        (writeTrust === 'external_untrusted' && operation.write_trust === 'agent_inferred') ||
        (action !== 'create' && operation.target_page_id !== page)
      )
        throw new OperationConflictError('operation_id already belongs to a different request.');
      return { fresh, operation };
    });
  }

  // Keep the confirmed identity available if a later child append or cache refresh is interrupted.
  observeCreatedPage(operationId: string, pageId: string): void {
    const page = normalizeId(pageId);
    const changed = this.stmt(
      `UPDATE write_operations SET target_page_id=? WHERE operation_id=?
      AND action='create' AND state='pending' AND (target_page_id IS NULL OR target_page_id=?)`,
    ).run(page, normalizeId(operationId), page).changes;
    if (changed !== 1) throw new Error('Cannot record the confirmed target of this pending create');
  }

  // Release only when the owner knows it has never sent a remote mutation.
  releaseUnsentOperation(id: string, hash: string): void {
    const result = this.stmt(
      "DELETE FROM write_operations WHERE operation_id=? AND request_hash=? AND state='pending' AND (action<>'create' OR target_page_id IS NULL)",
    ).run(normalizeId(id), hash);
    if (result.changes !== 1) throw new Error('Only the original pending request can be released.');
  }

  settleOperation(
    id: string,
    state: 'completed' | 'failed',
    result: unknown,
    targetPageId?: string,
    repairSourceId?: string,
  ): void {
    const json = JSON.stringify(result);
    if (json === undefined) throw new Error('A write result must be serializable.');
    const settle = () => {
      const changed = this.stmt(
        `UPDATE write_operations SET state=?, result_json=?, repair_source_id=?,
      target_page_id=coalesce(?,target_page_id), updated_at=? WHERE operation_id=? AND state='pending'`,
      ).run(
        state,
        json,
        repairSourceId ? normalizeId(repairSourceId) : null,
        targetPageId ? normalizeId(targetPageId) : null,
        new Date().toISOString(),
        normalizeId(id),
      ).changes;
      if (changed !== 1) throw new Error('Only a pending operation can be settled.');
      if (state !== 'completed') return;
      this.trust.settleExternal(normalizeId(id));
      if (
        targetPageId &&
        result &&
        typeof result === 'object' &&
        'capture_tier' in result &&
        result.capture_tier === 'episodic'
      ) {
        this.memory.captureDefaults(normalizeId(targetPageId));
      }
    };
    // Local asset ingestion already owns the transaction for both its blob reference and receipt.
    if (this.db.isTransaction) settle();
    else transaction(this.db, settle);
  }
}
