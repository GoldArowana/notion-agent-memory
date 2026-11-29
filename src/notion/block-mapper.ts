import {
  canonicalHash,
  KINDS,
  MODALITIES,
  normalizeId,
  type Block,
  type ContentBlock,
  type Kind,
  type MediaAsset,
  type Modality,
  type NativeCreateFields,
  type PageSnapshot,
} from '../domain/types.js';

import { nativeRichText, nodeFromNative, plainSpans, type AstBlock, type AstSpan } from './ast.js';
import { renderBlockFragment } from './markdown-codec.js';
import {
  memoryColumns,
  readMemoryProperties,
  writeMemoryProperties,
  type MemoryColumns,
} from './memory-properties.js';

type JsonObject = Record<string, unknown>;
const kinds: ReadonlySet<string> = new Set(KINDS);
const modalities: ReadonlySet<string> = new Set(MODALITIES);

function record(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isModality(type: string): type is Modality {
  return modalities.has(type);
}

export function assetLocationIdentity(hosting: MediaAsset['hosting_type'], url: string): string {
  return hosting === 'notion_hosted' ? url.split(/[?#]/, 1)[0]! : url;
}

/** Display metadata only. Vault storage keys never incorporate untrusted filenames. */
function mediaFilename(name: unknown, url: string): string | null {
  let label = string(name);
  if (!label) {
    if (!URL.canParse(url)) return null;
    label = new URL(url).pathname.split('/').at(-1) ?? '';
    try {
      label = decodeURIComponent(label);
    } catch {
      // Retain the original URL segment when its percent escapes are malformed.
    }
  }
  const basename = label
    .split(/[/\\]/)
    .at(-1)
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return basename && basename !== '.' && basename !== '..' ? basename : null;
}

interface Column {
  name: string;
  type: string;
}

export interface PropertySchema {
  title: string;
  kind?: Column;
  scope?: Column;
  tags?: Column;
  memory?: MemoryColumns;
}

export function validateSchema(dataSource: unknown): PropertySchema {
  const columns = Object.entries(record(record(dataSource).properties)).map(
    ([name, definition]) => ({
      name,
      type: string(record(definition).type),
    }),
  );
  const titles = columns.filter((column) => column.type === 'title');
  if (titles.length !== 1) throw new Error('The data source must have exactly one title property.');
  const schema: PropertySchema = { title: titles[0]!.name };
  const options = {
    kind: ['select'],
    scope: ['rich_text', 'select'],
    tags: ['multi_select'],
  };
  for (const field of ['kind', 'scope', 'tags'] as const) {
    const matches = columns.filter(
      (column) => column.name !== schema.title && column.name.toLowerCase() === field,
    );
    if (matches.length > 1) throw new Error(`Ambiguous data source properties for ${field}.`);
    const column = matches[0];
    if (!column) continue;
    if (!options[field].includes(column.type)) {
      throw new Error(`The ${column.name} property must use ${options[field].join(' or ')}.`);
    }
    schema[field] = column;
  }
  const memory = memoryColumns(record(record(dataSource).properties));
  if (Object.keys(memory).length) schema.memory = memory;
  return schema;
}

function textSpans(text: string): AstSpan[] {
  return text ? [{ type: 'text', text }] : [];
}

export function toNotionProperties(
  fields: NativeCreateFields,
  schema: PropertySchema,
  previous?: JsonObject,
): JsonObject {
  const pairs: [string, unknown][] = [];
  if (fields.title !== undefined)
    pairs.push([schema.title, { title: nativeRichText(textSpans(fields.title)) }]);
  for (const field of ['kind', 'scope', 'tags'] as const) {
    if (fields[field] === undefined) continue;
    const column = schema[field];
    if (!column && field === 'scope' && fields.scope === '' && fields.allowMissingEmptyScope)
      continue;
    if (!column)
      throw new Error(`Add a ${field} property to the data source before writing ${field}.`);
    if (field === 'tags') {
      pairs.push([column.name, { multi_select: fields.tags!.map((name) => ({ name })) }]);
    } else {
      const value = fields[field]!;
      pairs.push([
        column.name,
        column.type === 'select'
          ? { select: value ? { name: value } : null }
          : { rich_text: nativeRichText(textSpans(value)) },
      ]);
    }
  }
  if (schema.memory)
    pairs.push(...Object.entries(writeMemoryProperties(fields, schema.memory, previous)));
  return Object.fromEntries(pairs);
}

/** Convenience input for clients which supply a flat list of text or external media blocks. */
export function contentBlockToAst(input: ContentBlock): AstBlock {
  if ('url' in input) {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('Media blocks require an external HTTP(S) URL.');
    return {
      type: input.type,
      url: input.url,
      hosting_type: 'external',
      caption: textSpans(input.caption ?? ''),
      ...(input.type === 'file' ? { name: url.pathname.split('/').at(-1) || 'file' } : {}),
      children: [],
    };
  }
  if (input.type === 'code')
    return {
      type: 'code',
      rich_text: textSpans(input.text),
      language: input.language ?? 'plain text',
      caption: textSpans(input.caption ?? ''),
      children: [],
    };
  return { type: input.type, rich_text: textSpans(input.text), children: [] };
}

function plain(runs: unknown): string {
  // Extract display text even for native mentions that can only be passed through.
  return list(runs)
    .map((value) => {
      const run = record(value);
      return (
        string(run.plain_text) ||
        string(record(run.text).content) ||
        string(record(run.equation).expression)
      );
    })
    .join('');
}

function readAsset(
  type: Modality,
  payload: JsonObject,
  blockId: string,
  pageId: string,
): MediaAsset {
  const hosted = payload.type === 'file' || payload.type === 'file_upload';
  const file = record(hosted ? payload.file : payload.external);
  const url = string(file.url);
  return {
    asset_id: blockId,
    block_id: blockId,
    page_id: pageId,
    modality: type,
    hosting_type: hosted ? 'notion_hosted' : 'external',
    filename: mediaFilename(payload.name, url),
    original_url: url,
    url_expires_at: hosted ? string(file.expiry_time) || null : null,
    persistent_uri: null,
    sha256: null,
    transcript_or_ocr: null,
    processing_status: 'pending_mirror',
  };
}

function indexedText(node: AstBlock, data: JsonObject): string {
  if (node.type === 'table_row') return node.cells.map(plainSpans).join(' | ');
  if (node.type === 'readonly' && node.original_type === 'table_row')
    return list(data.cells).map(plain).join(' | ');
  if (node.type === 'equation') return node.expression;
  if (node.type === 'bookmark' || node.type === 'embed') {
    return [plainSpans(node.caption), node.url].filter(Boolean).join(' ');
  }
  const text = 'rich_text' in node ? plainSpans(node.rich_text) : plain(data.rich_text);
  const caption = 'caption' in node ? plainSpans(node.caption) : plain(data.caption);
  const label = string(data.name) || string(data.title) || plain(data.title);
  return [...new Set([text, caption, label].filter(Boolean))].join('\n');
}

export function mapBlock(
  raw: unknown,
  pageId: string,
  parentBlockId: string | null,
  position: number,
): { block: Block; asset: MediaAsset | null } {
  const entry = record(raw);
  const id = normalizeId(string(entry.id));
  const page = normalizeId(pageId);
  const type = string(entry.type) || 'unsupported';
  const payload = record(entry[type]);
  const asset = isModality(type) ? readAsset(type, payload, id, page) : null;
  const node = nodeFromNative(id, type, payload);
  return {
    block: {
      block_id: id,
      page_id: page,
      parent_block_id: parentBlockId === null ? null : normalizeId(parentBlockId),
      position,
      block_type: type,
      plain_text: indexedText(node, payload),
      markdown_fragment: renderBlockFragment(node),
      rich_metadata: payload,
      last_edited_time: string(entry.last_edited_time),
    },
    asset,
  };
}

function stableContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableContent);
  if (value === null || typeof value !== 'object') return value;
  const obj = record(value);
  return Object.fromEntries(
    Object.keys(obj).map((key) => {
      // The signed query and expiry timestamp rotate without the underlying file changing.
      // External URLs, including their query strings, remain part of the content identity.
      if (key === 'file' && obj.type === 'file') {
        const file = record(obj.file);
        const { expiry_time: _expiry, url, ...extra } = file;
        const address = typeof url === 'string' ? assetLocationIdentity('notion_hosted', url) : url;
        return [key, stableContent({ ...extra, url: address })];
      }
      return [key, stableContent(obj[key])];
    }),
  );
}

export function propertiesHash(properties: Record<string, unknown>): string {
  return canonicalHash(stableContent(properties));
}

export function mapPage(
  raw: unknown,
  dataSourceId: string,
  schema: PropertySchema,
  blocks: Block[],
  media_assets: MediaAsset[],
  syncedAt = new Date().toISOString(),
): PageSnapshot {
  const page = record(raw);
  const page_id = normalizeId(string(page.id));
  const properties = record(page.properties);
  const title = plain(record(properties[schema.title]).title);
  const selected = (column?: Column): string => {
    if (!column) return '';
    const value = record(properties[column.name]);
    return column.type === 'select' ? string(record(value.select).name) : plain(value.rich_text);
  };
  const candidate = selected(schema.kind);
  const kind: Kind = kinds.has(candidate) ? (candidate as Kind) : 'note';
  const tags = schema.tags
    ? list(record(properties[schema.tags.name]).multi_select)
        .map((item) => string(record(item).name))
        .filter(Boolean)
    : [];
  const status = page.in_trash || page.archived || page.is_archived ? 'archived' : 'active';
  const hashedBlocks = blocks
    .map((block) => ({
      id: block.block_id,
      parent: block.parent_block_id,
      position: block.position,
      type: block.block_type,
      payload: block.rich_metadata,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const contentProperties = Object.fromEntries(
    Object.entries(properties).filter(([, value]) => {
      const type = record(value).type;
      return type !== 'last_edited_time' && type !== 'last_edited_by';
    }),
  );
  const content_hash = canonicalHash(
    stableContent({ properties: contentProperties, status, blocks: hashedBlocks }),
  );
  return {
    source: {
      page_id,
      data_source_id: normalizeId(dataSourceId),
      title,
      kind,
      scope: selected(schema.scope),
      tags,
      source_url: string(page.url) || 'https://www.notion.so/' + page_id.replaceAll('-', ''),
      status,
      ...(string(page.created_time) ? { created_time: string(page.created_time) } : {}),
      ...readMemoryProperties(properties, schema.memory ?? {}),
      last_edited_time: string(page.last_edited_time),
      content_hash,
      synced_at: syncedAt,
      raw_properties: properties,
    },
    blocks,
    media_assets,
  };
}
