import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Extraction } from '../ai/provider.js';
import { chunksForExtraction, contentDigest, estimateTokens } from '../ai/segments.js';
import type { StoredAsset } from './asset-store.js';
import { searchable } from './segmenter.js';

/** All recall paths use this predicate on content_chunks AS u to fence superseded extraction revisions. */
export const isCurrentChunk = `(u.asset_id IS NULL OR EXISTS(
  SELECT 1 FROM media_assets m JOIN blob_ai_extractions e USING(blob_sha256)
  WHERE m.asset_id=u.asset_id AND m.ai_revision=e.revision))`;

/** Use with content_chunks AS u and media_assets AS m joined on the citing block.
 * Legacy text chunks can carry OCR even when their own asset_id is NULL. */
export const isExternalMediaChunk =
  "(u.asset_id IS NOT NULL OR m.hosting_type='external' OR m.transcript_or_ocr<>'') IS 1";

/** Canonical L2 passage shared by recall and paged expansion. Native media
 * links to its stable block binding, extracted segments retain verbatim text. */
export const fullChunkText = `CASE WHEN u.asset_id IS NULL AND m.asset_id IS NOT NULL THEN
    coalesce(nullif(b.plain_text,'')||char(10),'')||'notion://asset/'||m.block_id
  WHEN u.asset_id IS NULL AND b.block_id IS NOT NULL THEN
    coalesce(nullif(b.markdown_fragment,''),u.content_text) ELSE u.content_text END`;

// Search rowids survive migrations. FTS indexes segmented text while content_chunks
// retains verbatim text for citations and embeddings.
const chunkSchema = `
  CREATE TABLE content_chunks (
    chunk_id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES sources(page_id) ON DELETE CASCADE,
    block_id TEXT REFERENCES blocks(block_id) ON DELETE CASCADE,
    asset_id TEXT REFERENCES media_assets(asset_id) ON DELETE CASCADE,
    chunk_kind TEXT NOT NULL CHECK(chunk_kind IN ('text_block','image_vlm','audio_segment','video_segment','pdf_page')),
    chunk_index INTEGER NOT NULL CHECK(chunk_index>=0),
    heading_path TEXT NOT NULL CHECK(json_valid(heading_path)),
    start_ms INTEGER, end_ms INTEGER, page_number INTEGER, speaker TEXT,
    content_text TEXT NOT NULL, token_estimate INTEGER NOT NULL CHECK(token_estimate>=0),
    content_hash TEXT NOT NULL CHECK(length(content_hash)=64),
    FOREIGN KEY(block_id,page_id) REFERENCES blocks(block_id,page_id) ON DELETE CASCADE,
    CHECK((chunk_kind='text_block') = (asset_id IS NULL)),
    CHECK(asset_id IS NULL OR block_id IS NOT NULL),
    CHECK((chunk_kind IN ('audio_segment','video_segment')) = (start_ms IS NOT NULL AND end_ms IS NOT NULL)),
    CHECK(start_ms IS NULL OR (start_ms>=0 AND end_ms>=start_ms)),
    CHECK((chunk_kind='pdf_page') = (page_number IS NOT NULL)),
    CHECK(page_number IS NULL OR page_number>=1)
  ) STRICT;
  CREATE INDEX content_chunks_page ON content_chunks(page_id);
  CREATE INDEX content_chunks_block ON content_chunks(block_id);
  CREATE INDEX content_chunks_asset ON content_chunks(asset_id,chunk_kind,chunk_index) WHERE asset_id IS NOT NULL;
  CREATE TRIGGER discard_replaced_asset_chunks AFTER UPDATE OF blob_sha256,modality ON media_assets
    WHEN OLD.blob_sha256 IS NOT NEW.blob_sha256 OR OLD.modality IS NOT NEW.modality BEGIN
    DELETE FROM content_chunks WHERE asset_id=OLD.asset_id;
  END;
  CREATE TABLE search_chunks (
    rowid INTEGER PRIMARY KEY, chunk_id TEXT NOT NULL UNIQUE REFERENCES content_chunks(chunk_id) ON DELETE CASCADE,
    page_id TEXT NOT NULL, block_id TEXT, title TEXT NOT NULL, tags TEXT NOT NULL, content TEXT NOT NULL
  ) STRICT;
  CREATE INDEX chunks_by_page ON search_chunks(page_id);
`;

type AssetBinding = Pick<StoredAsset, 'asset_id' | 'page_id' | 'block_id' | 'modality'>;
type Chunk =
  | ReturnType<typeof chunksForExtraction>[number]
  | {
      chunk_kind: 'text_block';
      chunk_index: 0;
      content_text: string;
      content_hash: string;
      token_estimate: number;
      start_ms: null;
      end_ms: null;
      page_number: null;
      speaker: null;
    };

export class ContentChunks {
  private readonly save: StatementSync;
  private readonly project: StatementSync;
  constructor(
    private readonly db: DatabaseSync,
    private readonly withHeadings = true,
  ) {
    this.save = db.prepare(`INSERT INTO content_chunks
    (chunk_id,page_id,block_id,asset_id,chunk_kind,chunk_index,heading_path,start_ms,end_ms,page_number,speaker,content_text,token_estimate,content_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chunk_id) DO UPDATE SET
    page_id=excluded.page_id, heading_path=excluded.heading_path, start_ms=excluded.start_ms, end_ms=excluded.end_ms,
    page_number=excluded.page_number,speaker=excluded.speaker,content_text=excluded.content_text,
    token_estimate=excluded.token_estimate,content_hash=excluded.content_hash
    WHERE (page_id,heading_path,start_ms,end_ms,page_number,speaker,content_hash) IS NOT
      (excluded.page_id,excluded.heading_path,excluded.start_ms,excluded.end_ms,excluded.page_number,excluded.speaker,excluded.content_hash)`);

    // During the historical v4→v5 migration the heading column does not exist yet.
    const fields = withHeadings
      ? ['title', 'tags', 'content', 'heading']
      : ['title', 'tags', 'content'];
    this.project =
      db.prepare(`INSERT INTO search_chunks(rowid,chunk_id,page_id,block_id,${fields.join(',')})
      VALUES(?,?,?,?,${fields.map(() => '?').join(',')}) ON CONFLICT(chunk_id) DO UPDATE SET
      ${fields.map((key) => key + '=excluded.' + key).join(',')}
      WHERE (${fields.join(',')}) IS NOT (${fields.map((key) => 'excluded.' + key).join(',')})`);
  }

  private write(
    id: string,
    pageId: string,
    blockId: string | null,
    assetId: string | null,
    path: string,
    chunk: Chunk,
  ) {
    return Number(
      this.save.run(
        id,
        pageId,
        blockId,
        assetId,
        chunk.chunk_kind,
        chunk.chunk_index,
        path,
        chunk.start_ms,
        chunk.end_ms,
        chunk.page_number,
        chunk.speaker,
        chunk.content_text,
        chunk.token_estimate,
        chunk.content_hash,
      ).changes,
    );
  }

  text(
    pageId: string,
    blockId: string | null,
    path: string,
    raw: string,
    projection: { title: string; tags: string; content: string },
    existingRowid: number | null = null,
  ) {
    const id = blockId === null ? 'page:' + pageId : 'block:' + blockId;
    this.write(id, pageId, blockId, null, path, {
      chunk_kind: 'text_block',
      chunk_index: 0,
      content_text: raw,
      token_estimate: estimateTokens(raw),
      content_hash: contentDigest(raw),
      start_ms: null,
      end_ms: null,
      speaker: null,
      page_number: null,
    });
    this.project.run(
      existingRowid,
      id,
      pageId,
      blockId,
      projection.title,
      projection.tags,
      projection.content,
      ...(this.withHeadings ? [searchable((JSON.parse(path) as string[]).join(' '))] : []),
    );
  }

  media(asset: AssetBinding, extraction: Extraction): number {
    const meta = this.db
      .prepare(
        "SELECT json_extract(rich_metadata_json,'$.heading_path') AS path FROM blocks WHERE block_id=? AND page_id=?",
      )
      .get(asset.block_id, asset.page_id);
    if (!meta) throw new Error('Media block is missing from the index');
    const path = String(meta.path ?? '[]');
    const heading = searchable((JSON.parse(path) as string[]).join(' '));
    // The same MP4/WebM blob can be embedded as either native audio or video.
    // Reuse its observed timeline and attribute hits to the actual Notion block.
    const timed = extraction.modality === 'audio' || extraction.modality === 'video';
    const chunks = chunksForExtraction(
      timed && (asset.modality === 'audio' || asset.modality === 'video')
        ? { ...extraction, modality: asset.modality }
        : extraction,
    );
    const kind = chunks[0]?.chunk_kind;
    if (kind) {
      this.db
        .prepare(
          'DELETE FROM content_chunks WHERE asset_id=? AND (chunk_kind<>? OR chunk_index>=?)',
        )
        .run(asset.asset_id, kind, chunks.length);
    } else {
      this.db.prepare('DELETE FROM content_chunks WHERE asset_id=?').run(asset.asset_id);
    }
    let changed = 0;
    for (const chunk of chunks) {
      const id = 'asset:' + asset.asset_id + ':' + chunk.chunk_kind + ':' + chunk.chunk_index;
      const writes = this.write(id, asset.page_id, asset.block_id, asset.asset_id, path, chunk);
      changed += writes;
      if (writes)
        this.project.run(
          null,
          id,
          asset.page_id,
          asset.block_id,
          '',
          '',
          searchable(chunk.content_text),
          heading,
        );
    }
    return changed;
  }
}

export function replaceAssetChunks(
  db: DatabaseSync,
  asset: AssetBinding,
  extraction: Extraction,
): number {
  return new ContentChunks(db).media(asset, extraction);
}

/** The external FTS index already contains the segmented v4 postings. Build the new
 * content table and its projection first, then reconnect the existing FTS triggers. */
export function migrateContentChunks(db: DatabaseSync): void {
  const triggers = db
    .prepare(
      "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='search_chunks' AND name IN ('chunk_index_insert','chunk_index_delete','chunk_index_update')",
    )
    .all();
  db.exec(
    `DROP TRIGGER chunk_index_insert; DROP TRIGGER chunk_index_delete; DROP TRIGGER chunk_index_update;
    DROP INDEX chunks_by_page; DROP INDEX page_title_chunk; ALTER TABLE search_chunks RENAME TO search_chunks_v4;` +
      chunkSchema,
  );
  const chunks = new ContentChunks(db, false);
  const rows =
    db.prepare(`SELECT c.*, s.title AS page_title,b.plain_text, json_extract(b.rich_metadata_json,'$.heading_path') AS path,
    m.transcript_or_ocr FROM search_chunks_v4 c JOIN sources s USING(page_id)
    LEFT JOIN blocks b ON b.block_id=c.block_id LEFT JOIN media_assets m ON m.block_id=c.block_id ORDER BY c.rowid`);
  for (const row of rows.iterate()) {
    const block = row.block_id === null ? null : String(row.block_id);
    const raw =
      block === null
        ? String(row.page_title)
        : [row.plain_text, row.transcript_or_ocr].filter(Boolean).join(' ');
    chunks.text(
      String(row.page_id),
      block,
      String(row.path ?? '[]'),
      raw,
      { title: String(row.title), tags: String(row.tags), content: String(row.content) },
      Number(row.rowid),
    );
  }
  db.exec('DROP TABLE search_chunks_v4');
  for (const row of triggers) db.exec(String(row.sql));
}
