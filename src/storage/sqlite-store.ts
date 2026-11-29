import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  normalizeId,
  type Block,
  type MediaAsset,
  type PageSnapshot,
  type SearchInput,
  type Source,
} from '../domain/types.js';
import { propertiesHash } from '../notion/block-mapper.js';
import { headingPaths } from '../notion/block-index.js';
import { ensureSourceScope } from './source-scope.js';
import { initialize } from './schema.js';
import { transaction } from './transaction.js';
import { KnowledgeGraph } from './knowledge-graph.js';
import { SyncJobs } from './sync-jobs.js';
import { matchExpression, searchable } from './segmenter.js';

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
  sync_revision: number;
};
type BlockRow = Omit<Block, 'rich_metadata'> & { rich_metadata_json: string };
type Action = 'create' | 'update' | 'archive';
interface Operation {
  request_hash: string;
  state: 'pending' | 'completed' | 'failed';
  result_json: string | null;
  action: Action;
  target_page_id: string | null;
}

function upsertSql(table: string, columns: string[]): string {
  const fields = columns.slice(1);
  return `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?')})
    ON CONFLICT(${columns[0]}) DO UPDATE SET ${fields.map((k) => k + '=excluded.' + k)}
    WHERE (${fields}) IS NOT (${fields.map((k) => 'excluded.' + k)})`;
}

// SQL identifiers are declared here; only values from Notion are bound at runtime.
const saveSource = upsertSql('sources', [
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
]);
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
const saveMedia = upsertSql('media_assets', [
  'asset_id',
  'block_id',
  'page_id',
  'modality',
  'hosting_type',
  'original_url',
  'url_expires_at',
  'persistent_uri',
  'sha256',
  'transcript_or_ocr',
  'processing_status',
]);

// Signatures rotate independently of the underlying Notion-hosted file.
function assetIdentity(asset: MediaAsset): string {
  if (asset.hosting_type === 'notion_hosted') return asset.original_url.split(/[?#]/, 1)[0]!;
  return asset.original_url;
}

function mergeProcessing(asset: MediaAsset, old: MediaAsset | undefined): MediaAsset {
  if (
    !old ||
    old.block_id !== asset.block_id ||
    old.modality !== asset.modality ||
    (old.sha256 && asset.sha256
      ? old.sha256 !== asset.sha256
      : old.hosting_type !== asset.hosting_type || assetIdentity(old) !== assetIdentity(asset))
  )
    return asset;
  return {
    ...asset,
    persistent_uri: asset.persistent_uri ?? old.persistent_uri,
    sha256: asset.sha256 ?? old.sha256,
    transcript_or_ocr: asset.transcript_or_ocr ?? old.transcript_or_ocr,
    processing_status:
      asset.processing_status === 'pending' ? old.processing_status : asset.processing_status,
  };
}

export class SqliteStore {
  private readonly db: DatabaseSync;
  readonly graph: KnowledgeGraph;
  readonly jobs: SyncJobs;
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.db = new DatabaseSync(path);
    try {
      initialize(this.db);
      ensureSourceScope(this.db);
      this.graph = new KnowledgeGraph(this.db);
      this.jobs = new SyncJobs(this.db);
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

  bind(
    primaryId: string,
    extras: readonly string[] = [],
    roles: Readonly<Record<string, DataSourceRole>> = {},
  ): void {
    const primary = normalizeId(primaryId);
    const selected = new Map<string, DataSourceRole>();
    for (const extra of extras) {
      const id = normalizeId(extra);
      selected.set(id, roles[id] ?? 'general');
    }
    selected.set(primary, 'sources');
    transaction(this.db, () => {
      const bound = this.getState('data_source_id');
      if (bound !== null && bound !== primary)
        throw new Error('Cache is bound to a different Notion data source.');
      if (bound === null) this.setState('data_source_id', primary);
      this.db.exec('DELETE FROM connection_source_ids');
      const allow = this.stmt('INSERT INTO connection_source_ids(data_source_id) VALUES (?)');
      for (const id of selected.keys()) allow.run(id);
      // A removed source can lose permissions while offline. Re-enabling it starts a fresh inventory.
      const removed = this.stmt(
        'SELECT data_source_id FROM data_sources WHERE enabled=1 AND data_source_id NOT IN (SELECT data_source_id FROM connection_source_ids)',
      ).all();
      for (const row of removed) {
        const id = String(row.data_source_id);
        this.stmt(
          "DELETE FROM search_chunks WHERE page_id IN(SELECT page_id FROM sources WHERE data_source_id=? AND status='active')",
        ).run(id);
        this.stmt(
          "UPDATE sources SET status='archived',sync_revision=sync_revision+1 WHERE data_source_id=? AND status='active'",
        ).run(id);
        this.stmt(
          "UPDATE data_sources SET enabled=0,watermark_iso=NULL,watermark_page_ids_json='[]',schema_hash=NULL,last_full_reconcile_at=NULL WHERE data_source_id=?",
        ).run(id);
      }
      const register = this.stmt(`INSERT INTO data_sources(data_source_id,role) VALUES(?,?)
        ON CONFLICT(data_source_id) DO UPDATE SET role=excluded.role,enabled=1
        WHERE enabled=0 OR role<>excluded.role`);
      for (const [id, role] of selected) register.run(id, role);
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
      `SELECT s.data_source_id,s.status,s.last_edited_time,s.properties_hash,s.sync_revision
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

  upsertPage(page: PageSnapshot, listingHash?: string): number {
    return transaction(this.db, () => this.storePage(page, listingHash));
  }

  /** Commit only if no other writer published a newer page or tombstone during the HTTP read. */
  commitSyncRead(
    id: string,
    expectedRevision: string | null,
    snapshot: PageSnapshot | null,
  ): { applied: boolean; archived: number; edges: number } {
    const pageId = normalizeId(id);
    if (snapshot && normalizeId(snapshot.source.page_id) !== pageId)
      throw new Error('Snapshot page ID does not match sync target.');
    return transaction(this.db, () => {
      if (this.pageRevision(pageId) !== expectedRevision) {
        return { applied: false, archived: 0, edges: 0 };
      }
      if (snapshot) return { applied: true, archived: 0, edges: this.storePage(snapshot) };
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

  private storePage(page: PageSnapshot, listingHash?: string): number {
    const source = page.source;
    const pageId = normalizeId(source.page_id);
    const sourceId = normalizeId(source.data_source_id);
    const paths = headingPaths(page.blocks);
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
      JSON.stringify(source.raw_properties),
      page.listing_properties_hash ?? listingHash ?? propertiesHash(source.raw_properties),
    );
    this.stmt('UPDATE sources SET sync_revision=sync_revision+1 WHERE page_id=?').run(pageId);
    this.stmt(
      `INSERT INTO search_chunks(page_id,block_id,title,tags,content) VALUES (?,NULL,?,?,'')
        ON CONFLICT(page_id) WHERE block_id IS NULL DO UPDATE SET title=excluded.title,tags=excluded.tags
        WHERE (title,tags) IS NOT (excluded.title,excluded.tags)`,
    ).run(pageId, searchable(source.title), searchable(source.tags.join(' ')));
    // A block move cascades its old asset row. Snapshot eligible enrichment before transferring ownership.
    const incomingIds = JSON.stringify([...paths.keys()]);
    const movedMedia = this.stmt(
      `SELECT m.* FROM media_assets m JOIN sources USING(page_id)
      JOIN active_data_sources USING(data_source_id) WHERE m.page_id<>?
      AND m.block_id IN(SELECT value FROM json_each(?))`,
    ).all(pageId, incomingIds) as unknown as MediaAsset[];
    for (const block of page.blocks) {
      const id = normalizeId(block.block_id);
      if (normalizeId(block.page_id) !== pageId) throw new Error('Block belongs to another page.');
      const parent = block.parent_block_id === null ? null : normalizeId(block.parent_block_id);
      // A block moved between pages may still have cached assets on the previous page.
      const displaced = this.stmt(
        'DELETE FROM blocks WHERE block_id=? AND page_id<>? RETURNING page_id',
      ).get(id, pageId);
      if (displaced)
        this.stmt('UPDATE sources SET sync_revision=sync_revision+1 WHERE page_id=?').run(
          displaced.page_id!,
        );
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
      [...movedMedia, ...previousMedia].map((asset) => [asset.asset_id, asset]),
    );
    const mediaText = new Map<string, string[]>();
    const assetIds = new Set<string>();
    for (const item of page.media_assets) {
      const blockId = normalizeId(item.block_id);
      if (
        normalizeId(item.page_id) !== pageId ||
        !paths.has(blockId) ||
        assetIds.has(item.asset_id)
      )
        throw new Error('Invalid or duplicate media in page snapshot.');
      assetIds.add(item.asset_id);
      const asset = mergeProcessing(item, oldAssets.get(item.asset_id));
      this.stmt(saveMedia).run(
        asset.asset_id,
        blockId,
        pageId,
        asset.modality,
        asset.hosting_type,
        asset.original_url,
        asset.url_expires_at,
        asset.persistent_uri,
        asset.sha256,
        asset.transcript_or_ocr,
        asset.processing_status,
      );
      const terms = mediaText.get(blockId) ?? [];
      terms.push(asset.modality, asset.transcript_or_ocr ?? '');
      mediaText.set(blockId, terms);
    }
    for (const asset of previousMedia) {
      if (!assetIds.has(asset.asset_id))
        this.stmt('DELETE FROM media_assets WHERE asset_id=?').run(asset.asset_id);
    }
    for (const { block_id } of this.stmt('SELECT block_id FROM blocks WHERE page_id=?').all(
      pageId,
    )) {
      if (!paths.has(String(block_id)))
        this.stmt('DELETE FROM blocks WHERE block_id=?').run(block_id!);
    }
    for (const block of page.blocks) {
      const id = normalizeId(block.block_id);
      const text = [block.plain_text, ...(mediaText.get(id) ?? [])].join(' ');
      this.stmt(
        `INSERT INTO search_chunks(page_id,block_id,title,tags,content) VALUES (?,?,'','',?)
          ON CONFLICT(block_id) DO UPDATE SET content=excluded.content WHERE content IS NOT excluded.content`,
      ).run(pageId, id, searchable(text));
    }
    if (source.status === 'archived')
      this.stmt('DELETE FROM search_chunks WHERE page_id=?').run(pageId);
    return this.graph.replacePage(pageId, source.raw_properties, page.blocks);
  }

  private getMedia(id: string): MediaAsset[] {
    return this.stmt('SELECT * FROM media_assets WHERE page_id=? ORDER BY block_id,asset_id').all(
      id,
    ) as unknown as MediaAsset[];
  }

  getPage(id: string): PageSnapshot | null {
    return transaction(this.db, () => this.readPage(normalizeId(id)), 'read');
  }

  private readPage(pageId: string): PageSnapshot | null {
    const row = this.stmt(
      'SELECT s.* FROM sources s JOIN active_data_sources d USING(data_source_id) WHERE page_id=? AND d.enabled=1',
    ).get(pageId) as unknown as SourceRow | undefined;
    if (!row) return null;
    const {
      tags_json,
      raw_properties_json,
      properties_hash: _fingerprint,
      sync_revision: _revision,
      ...data
    } = row;
    const source = {
      ...data,
      tags: JSON.parse(tags_json) as string[],
      raw_properties: JSON.parse(raw_properties_json) as Source['raw_properties'],
    };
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
    return { source, blocks, media_assets: this.getMedia(pageId).map((asset) => ({ ...asset })) };
  }

  stats(): { sources: number; blocks: number; media_assets: number; pending_media: number } {
    const row = this.stmt(
      `SELECT
      (SELECT count(*) FROM sources JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS sources,
      (SELECT count(*) FROM blocks JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS blocks,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active') AS media_assets,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) JOIN active_data_sources USING(data_source_id) WHERE enabled=1 AND status='active' AND processing_status='pending') AS pending_media`,
    ).get()!;
    return {
      sources: Number(row.sources),
      blocks: Number(row.blocks),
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
    if (changed) this.stmt('DELETE FROM search_chunks WHERE page_id=?').run(id);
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
      return archived;
    });
  }

  search(input: SearchInput) {
    const expression = matchExpression(input.query);
    if (expression === null) return [];
    const filters = ["s.status='active'", 'd.enabled=1', 'chunks_fts MATCH ?'];
    const values: SQLInputValue[] = [expression];
    for (const [column, value] of [
      ['scope', input.scope],
      ['kind', input.kind],
    ] as const) {
      if (value !== undefined) {
        filters.push('s.' + column + '=?');
        values.push(value);
      }
    }
    if (input.tags?.length) {
      filters.push(
        'NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (SELECT 1 FROM json_each(s.tags_json) t WHERE t.value=wanted.value))',
      );
      values.push(JSON.stringify(input.tags));
    }
    if (input.modality !== undefined) {
      filters.push(
        'EXISTS (SELECT 1 FROM media_assets m WHERE m.page_id=c.page_id AND (c.block_id IS NULL OR m.block_id=c.block_id) AND m.modality=?)',
      );
      values.push(input.modality);
    }
    const rows = this.stmt(
      `SELECT c.page_id, c.block_id, b.block_type, s.title,s.tags_json,s.kind,s.scope, s.content_hash,s.last_edited_time,
      coalesce(json_extract(b.rich_metadata_json,'$.heading_path'),'[]') AS heading_path,
      CASE WHEN c.block_id IS NULL THEN s.title ELSE
        trim(b.plain_text || ' ' || coalesce((SELECT group_concat(m.transcript_or_ocr,' ') FROM media_assets m WHERE m.block_id=c.block_id),''))
      END AS excerpt,
      bm25(chunks_fts,0,0,6,3,1) AS rank
      FROM chunks_fts JOIN search_chunks c ON c.rowid=chunks_fts.rowid
      JOIN sources s ON s.page_id=c.page_id JOIN active_data_sources d ON d.data_source_id=s.data_source_id LEFT JOIN blocks b ON b.block_id=c.block_id
      WHERE ${filters.join(' AND ')} ORDER BY rank,c.page_id,c.block_id LIMIT ?`,
    ).all(...values, Math.min(100, Math.max(1, input.limit ?? 20)));
    return rows.map((row) => {
      const pageId = String(row.page_id);
      const blockId = row.block_id === null ? null : String(row.block_id);
      const url =
        'https://www.notion.so/' +
        pageId.replaceAll('-', '') +
        (blockId ? '#' + blockId.replaceAll('-', '') : '');
      return {
        page_id: pageId,
        block_id: blockId,
        block_type: row.block_type === null ? null : String(row.block_type),
        content_hash: String(row.content_hash),
        last_edited_time: String(row.last_edited_time),
        title: String(row.title),
        heading_path: JSON.parse(String(row.heading_path)) as string[],
        kind: row.kind as Source['kind'],
        scope: String(row.scope),
        tags: JSON.parse(String(row.tags_json)) as string[],
        excerpt: String(row.excerpt).slice(0, 400),
        score: -Number(row.rank),
        url,
      };
    });
  }

  claimOperation(
    id: string,
    hash: string,
    action: Action,
    target: string | null,
  ): { fresh: boolean; operation: Operation } {
    const op = normalizeId(id);
    const page = target === null ? null : normalizeId(target);
    return transaction(this.db, () => {
      const now = new Date().toISOString();
      const fresh =
        this.stmt(
          `INSERT INTO write_operations(operation_id,request_hash,action,target_page_id,state,created_at,updated_at)
        VALUES (?,?,?,?,'pending',?,?) ON CONFLICT(operation_id) DO NOTHING`,
        ).run(op, hash, action, page, now, now).changes === 1;
      const operation = this.stmt(
        'SELECT request_hash,action,target_page_id,state,result_json FROM write_operations WHERE operation_id=?',
      ).get(op) as unknown as Operation;
      if (
        operation.request_hash !== hash ||
        operation.action !== action ||
        (action !== 'create' && operation.target_page_id !== page)
      )
        throw new Error('operation_id already belongs to a different request.');
      return { fresh, operation };
    });
  }

  // Release only when the owner knows it has never sent a remote mutation.
  releaseUnsentOperation(id: string, hash: string): void {
    const result = this.stmt(
      "DELETE FROM write_operations WHERE operation_id=? AND request_hash=? AND state='pending'",
    ).run(normalizeId(id), hash);
    if (result.changes !== 1) throw new Error('Only the original pending request can be released.');
  }

  settleOperation(
    id: string,
    state: 'completed' | 'failed',
    result: unknown,
    targetPageId?: string,
  ): void {
    const json = JSON.stringify(result);
    if (json === undefined) throw new Error('A write result must be serializable.');
    const changed = this.stmt(
      `UPDATE write_operations SET state=?, result_json=?,
      target_page_id=coalesce(?,target_page_id), updated_at=? WHERE operation_id=? AND state='pending'`,
    ).run(
      state,
      json,
      targetPageId ? normalizeId(targetPageId) : null,
      new Date().toISOString(),
      normalizeId(id),
    ).changes;
    if (changed !== 1) throw new Error('Only a pending operation can be settled.');
  }
}
