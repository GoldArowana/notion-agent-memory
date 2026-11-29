import type { MediaToolOptions } from '../ai/media-tools.js';
import type { AssetVault } from '../assets/vault.js';
import { visualContent } from '../assets/visual-content.js';
import { canonicalHash, normalizeId } from '../domain/types.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { isUntrustedPassage, untrustedEnvelope } from '../security/memory-trust.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

export interface ExpandInput {
  page_id?: string;
  chunk_ids?: string[];
  scope?: string;
  as_of_iso?: string;
  include_history?: boolean;
  include_visual_base64?: boolean;
  offset?: number;
  limit?: number;
  text_offset?: number;
}

function integer(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('Invalid expansion pagination');
  return value;
}

function citation(page: string, block?: string | null) {
  return (
    'https://www.notion.so/' +
    page.replaceAll('-', '') +
    (block ? '#' + block.replaceAll('-', '') : '')
  );
}

// SQLite substr indexes Unicode code points. Share that unit with page-body cursors.
function textWindow(text: string, offset: number, limit: number) {
  let count = 0,
    result = '';
  for (const char of text) {
    if (count === offset + limit) return { text: result, next_text_offset: count };
    if (count >= offset) result += char;
    count++;
  }
  return { text: result, next_text_offset: null };
}

export class MemoryExpansion {
  constructor(
    private readonly store: SqliteStore,
    private readonly vault: AssetVault,
    private readonly maxBytes: number,
    private readonly mediaTools: MediaToolOptions = {},
  ) {}

  async expand(input: ExpandInput) {
    const pageId = input.page_id === undefined ? undefined : normalizeId(input.page_id);
    const ids = input.chunk_ids;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > 16 ||
        ids.some((id) => typeof id !== 'string' || !id.length || id.length > 512) ||
        new Set(ids).size !== ids.length)
    )
      throw new Error('Expected 1 to 16 unique chunk IDs');
    if (!pageId && !ids) throw new Error('Supply a page ID or chunk IDs');
    const offset = integer(input.offset ?? 0, 0, 2147483647),
      limit = integer(input.limit ?? 8, 1, 16);
    const textOffset = integer(input.text_offset ?? 0, 0, 2147483647);
    const textLimit = Math.min(
      16000,
      Math.floor(96000 / (Math.min(ids?.length ?? limit, limit) + (pageId && !ids ? 1 : 0))),
    );
    const filter: MemoryFilter = {
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.as_of_iso === undefined ? {} : { as_of_iso: input.as_of_iso }),
      ...(input.include_history === undefined ? {} : { include_history: input.include_history }),
    };
    const read = () => {
      const page = pageId
        ? this.store.memory.list({ ...filter, page_ids: [pageId] })[0]
        : undefined;
      if (pageId && !page) throw new Error('Requested memory is unavailable in this scope');
      const rows = this.store.retrieval.expansionRows(
        {
          ...(pageId ? { pageId } : {}),
          ...(ids ? { chunkIds: ids } : {}),
          limit: ids?.length ?? limit + 1,
          offset: ids ? 0 : offset,
          textOffset,
          textLimit,
        },
        filter,
      );
      if (ids && rows.length !== ids.length)
        throw new Error('Requested chunks are unavailable in this scope');
      const window = rows.slice(ids ? offset : 0, (ids ? offset : 0) + limit);
      return {
        page: page
          ? {
              id: page.page_id,
              title: page.title,
              hash: page.content_hash,
              edited: page.last_edited_time,
              revision: this.store.pageRevision(page.page_id),
              external: this.store.disclosure.untrustedBootstrap(page.page_id),
            }
          : null,
        rows: window.map((row) => ({
          ...row,
          external_page:
            ids && row.block_id === null
              ? this.store.disclosure.untrustedBootstrap(row.page_id)
              : false,
        })),
        more: rows.length > (ids ? offset : 0) + limit,
      };
    };
    const selected = this.store.retrieval.withSnapshot(read);
    const warnings = new Set<string>();
    const protect = (value: string, external: boolean, source: string) => {
      if (!external) return value;
      const quoted = untrustedEnvelope(value, source);
      for (const flag of quoted.warnings) warnings.add(flag);
      return quoted.text;
    };
    const pageWindow = (id: string, hash: string, edited: string) => {
      const page = this.store.getPage(id);
      if (!page || page.source.content_hash !== hash || page.source.last_edited_time !== edited)
        throw new Error('Memory changed during expansion; retry');
      return textWindow(renderMemoryMarkdown(page.blocks), textOffset, textLimit);
    };
    const label = (value: string) => textWindow(value, 0, 256).text;
    const { images, visuals } = input.include_visual_base64
      ? await visualContent(
          selected.rows,
          this.store.assets,
          this.vault,
          this.maxBytes,
          this.mediaTools,
        )
      : { images: [], visuals: [] };
    // Pin text rendering and the authorization decision to the same post-I/O snapshot.
    const { pageBody, chunks } = this.store.retrieval.withSnapshot(() => {
      if (canonicalHash(read()) !== canonicalHash(selected))
        throw new Error('Memory changed during expansion; retry');
      let pageBody;
      if (selected.page && !ids) {
        const { id, title, external, hash, edited } = selected.page;
        const url = citation(id),
          window = pageWindow(id, hash, edited);
        pageBody = {
          page_id: id,
          title: protect(label(title), external, url),
          body_markdown: protect(window.text, selected.page.external, url),
          next_text_offset: window.next_text_offset,
          url,
        };
      }
      const chunks = selected.rows.map((row) => {
        const url = citation(row.page_id, row.block_id);
        const external = row.external_page || isUntrustedPassage(row.trust_tier, row);
        const quote = (value: string) => protect(value, external, url);
        const passage =
          ids && row.block_id === null
            ? pageWindow(row.page_id, row.page_hash, row.page_edited)
            : {
                text: row.text,
                next_text_offset:
                  row.text_length > textOffset + textLimit ? textOffset + textLimit : null,
              };
        return {
          page_id: row.page_id,
          block_id: row.block_id,
          chunk_id: row.chunk_id,
          chunk_kind: row.kind,
          title: quote(label(row.title)),
          heading_path: (JSON.parse(row.heading_path) as string[])
            .slice(-6)
            .map((part) => quote(label(part))),
          text: quote(passage.text),
          speaker: row.speaker ? quote(label(row.speaker)) : null,
          asset_id: row.asset_id,
          start_ms: row.start_ms,
          end_ms: row.end_ms,
          page_number: row.page_number,
          trust_tier: row.trust_tier,
          content_trust_tier: external ? 'external_untrusted' : row.trust_tier,
          next_text_offset: passage.next_text_offset,
          url,
        };
      });
      return { pageBody, chunks };
    });
    for (;;) {
      const text = JSON.stringify({
        detail_level: 'l2',
        ...pageBody,
        chunks,
        visuals,
        warning_flags: [...warnings],
        ...(images.length ? { visual_content_trust: 'external_untrusted' } : {}),
        text_offset: textOffset,
        next_offset: selected.more ? offset + limit : null,
      });
      const result = { content: [{ type: 'text' as const, text }, ...images] };
      if (Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024) return result;
      if (!images.length)
        throw new Error('Expansion exceeds the response limit; use a smaller limit');
      for (const location of visuals)
        if (location.content_index === images.length) {
          location.status = 'output_limit';
          delete location.content_index;
        }
      images.pop();
    }
  }
}
