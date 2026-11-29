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
import { headingPaths } from '../notion/block-index.js';
import { initialize, transaction } from './schema.js';
import { matchExpression, searchable } from './segmenter.js';

type SourceRow = Omit<Source, 'tags' | 'raw_properties'> & {
  tags_json: string;
  raw_properties_json: string;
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
    old.modality !== asset.modality ||
    old.hosting_type !== asset.hosting_type ||
    assetIdentity(old) !== assetIdentity(asset)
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
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.db = new DatabaseSync(path);
    try {
      initialize(this.db);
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

  private ensureBound(id: string): void {
    const bound = this.getState('data_source_id');
    if (bound !== null && bound !== id)
      throw new Error('Cache is bound to a different Notion data source.');
    if (bound === null) this.setState('data_source_id', id);
  }

  bind(dataSourceId: string): void {
    transaction(this.db, () => this.ensureBound(normalizeId(dataSourceId)));
  }

  upsertPage(page: PageSnapshot): void {
    const source = page.source;
    const pageId = normalizeId(source.page_id);
    const sourceId = normalizeId(source.data_source_id);
    const paths = headingPaths(page.blocks);
    transaction(this.db, () => {
      this.ensureBound(sourceId);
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
      );
      this.stmt(
        `INSERT INTO search_chunks(page_id,block_id,title,tags,content) VALUES (?,NULL,?,?,'')
        ON CONFLICT(page_id) WHERE block_id IS NULL DO UPDATE SET title=excluded.title,tags=excluded.tags
        WHERE (title,tags) IS NOT (excluded.title,excluded.tags)`,
      ).run(pageId, searchable(source.title), searchable(source.tags.join(' ')));
      for (const block of page.blocks) {
        const id = normalizeId(block.block_id);
        if (normalizeId(block.page_id) !== pageId)
          throw new Error('Block belongs to another page.');
        const parent = block.parent_block_id === null ? null : normalizeId(block.parent_block_id);
        // A block moved between pages may still have cached assets on the previous page.
        this.stmt('DELETE FROM blocks WHERE block_id=? AND page_id<>?').run(id, pageId);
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
      const oldAssets = new Map(previousMedia.map((asset) => [asset.asset_id, asset]));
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
    });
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
    const row = this.stmt('SELECT * FROM sources WHERE page_id=?').get(pageId) as unknown as
      SourceRow | undefined;
    if (!row) return null;
    const { tags_json, raw_properties_json, ...data } = row;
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
      (SELECT count(*) FROM sources WHERE status='active') AS sources,
      (SELECT count(*) FROM blocks JOIN sources USING(page_id) WHERE status='active') AS blocks,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) WHERE status='active') AS media_assets,
      (SELECT count(*) FROM media_assets JOIN sources USING(page_id) WHERE status='active' AND processing_status='pending') AS pending_media`,
    ).get()!;
    return {
      sources: Number(row.sources),
      blocks: Number(row.blocks),
      media_assets: Number(row.media_assets),
      pending_media: Number(row.pending_media),
    };
  }

  markArchived(id: string): void {
    this.stmt("UPDATE sources SET status='archived' WHERE page_id=? AND status='active'").run(
      normalizeId(id),
    );
  }

  archiveMissing(seen: ReadonlySet<string>): number {
    const ids = new Set(Array.from(seen, normalizeId));
    return transaction(this.db, () => {
      let count = 0;
      for (const row of this.stmt("SELECT page_id FROM sources WHERE status='active'").all()) {
        const id = String(row.page_id);
        if (!ids.has(id)) {
          this.markArchived(id);
          count++;
        }
      }
      return count;
    });
  }

  search(input: SearchInput) {
    const expression = matchExpression(input.query);
    if (expression === null) return [];
    const filters = ["s.status='active'", 'chunks_fts MATCH ?'];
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
      JOIN sources s ON s.page_id=c.page_id LEFT JOIN blocks b ON b.block_id=c.block_id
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
