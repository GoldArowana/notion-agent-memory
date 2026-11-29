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
  type PageFields,
  type PageSnapshot,
} from '../domain/types.js';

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

interface Column {
  name: string;
  type: string;
}

export interface PropertySchema {
  title: string;
  kind?: Column;
  scope?: Column;
  tags?: Column;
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
  return schema;
}

function nativeRichText(text: string): JsonObject[] {
  // Notion limits each run to 2000 characters and each rich_text array to 100 items.
  // Use UTF-16 length conservatively, keeping surrogate pairs in the same run.
  const runs: JsonObject[] = [];
  for (let start = 0; start < text.length;) {
    if (runs.length === 100)
      throw new Error('Text exceeds the Notion limit for one rich text array.');
    let end = Math.min(start + 2000, text.length);
    const unit = text.charCodeAt(end - 1);
    if (end < text.length && unit >= 0xd800 && unit <= 0xdbff) end--;
    runs.push({ type: 'text', text: { content: text.slice(start, end) } });
    start = end;
  }
  return runs;
}

export function toNotionProperties(fields: PageFields, schema: PropertySchema): JsonObject {
  const pairs: [string, unknown][] = [];
  if (fields.title !== undefined)
    pairs.push([schema.title, { title: nativeRichText(fields.title) }]);
  for (const field of ['kind', 'scope', 'tags'] as const) {
    if (fields[field] === undefined) continue;
    const column = schema[field];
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
          : { rich_text: nativeRichText(value) },
      ]);
    }
  }
  return Object.fromEntries(pairs);
}

export function toNotionBlock(input: ContentBlock): JsonObject {
  const type = input.type;
  let payload: JsonObject;
  if ('url' in input) {
    const url = new URL(input.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('Media blocks require an external HTTP(S) URL.');
    }
    payload = {
      type: 'external',
      external: { url: input.url },
      caption: nativeRichText(input.caption ?? ''),
      ...(type === 'file' ? { name: url.pathname.split('/').at(-1) || 'file' } : {}),
    };
  } else {
    if (input.text === undefined) throw new Error(`The ${type} block requires text.`);
    payload = { rich_text: nativeRichText(input.text) };
    if (type === 'code') {
      payload.language = input.language ?? 'plain text';
      if (input.caption) payload.caption = nativeRichText(input.caption);
    }
  }
  return { object: 'block', type, [type]: payload };
}

function runText(raw: unknown): string {
  const run = record(raw);
  return (
    string(run.plain_text) ||
    string(record(run.text).content) ||
    string(record(run.equation).expression)
  );
}

function plain(runs: unknown): string {
  return list(runs).map(runText).join('');
}

function escapeInline(text: string): string {
  return text.replace(/[\\`*_[\]<>~]/g, '\\$&');
}

function destination(url: string): string {
  if (!/^(https?:\/\/|mailto:|tel:)/i.test(url)) return '';
  return '<' + url.replace(/[<>\s\\]/g, (char) => encodeURIComponent(char)) + '>';
}

function ticks(text: string, minimum: number): string {
  let size = minimum;
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
  return '`'.repeat(size);
}

function markdown(runs: unknown): string {
  return list(runs)
    .map((raw) => {
      const run = record(raw);
      const text = runText(run);
      const style = record(run.annotations);
      let md = escapeInline(text);
      if (style.code && text) {
        const fence = ticks(text, 1);
        const pad = /^[` ]|[` ]$/.test(text) ? ' ' : '';
        md = fence + pad + text + pad + fence;
      }
      if (style.bold) md = '**' + md + '**';
      if (style.italic) md = '_' + md + '_';
      if (style.strikethrough) md = '~~' + md + '~~';
      const url = destination(string(run.href) || string(record(record(run.text).link).url));
      return url ? '[' + md + '](' + url + ')' : md;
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
  return {
    asset_id: blockId,
    block_id: blockId,
    page_id: pageId,
    modality: type,
    hosting_type: hosted ? 'notion_hosted' : 'external',
    original_url: string(file.url),
    url_expires_at: hosted ? string(file.expiry_time) || null : null,
    persistent_uri: null,
    sha256: null,
    transcript_or_ocr: null,
    processing_status: 'pending',
  };
}

function renderBlock(type: string, data: JsonObject, asset: MediaAsset | null): [string, string] {
  const text = plain(data.rich_text);
  const md = markdown(data.rich_text);
  const caption = plain(data.caption);
  const mdCaption = markdown(data.caption);
  if (asset) {
    const name = string(data.name);
    const label = mdCaption || escapeInline(name || type);
    const url = destination(asset.original_url);
    return [
      [caption, ...(name && name !== caption ? [name] : [])].filter(Boolean).join('\n'),
      url ? (type === 'image' ? '![' : '[') + label + '](' + url + ')' : label,
    ];
  }
  switch (type) {
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
    case 'heading_4':
      return [text, '#'.repeat(Number(type.at(-1))) + ' ' + md];
    case 'bulleted_list_item':
      return [text, '- ' + md];
    case 'numbered_list_item':
      return [text, '1. ' + md];
    case 'to_do':
      return [text, (data.checked ? '- [x] ' : '- [ ] ') + md];
    case 'quote':
    case 'callout':
      return [text, md.replace(/^/gm, '> ')];
    case 'code': {
      const fence = ticks(text, 3);
      const language = string(data.language).replace(/[\r\n`]/g, '');
      const body = fence + language + '\n' + text + '\n' + fence;
      return [
        [text, caption].filter(Boolean).join('\n'),
        mdCaption ? body + '\n\n' + mdCaption : body,
      ];
    }
    case 'table_row': {
      const cells = list(data.cells);
      return [
        cells.map(plain).join(' | '),
        '| ' + cells.map((cell) => markdown(cell).replaceAll('|', '\\|')).join(' | ') + ' |',
      ];
    }
    case 'divider':
      return ['', '---'];
    case 'equation':
      return [string(data.expression), '$$' + string(data.expression) + '$$'];
    case 'child_page':
    case 'child_database':
      return [string(data.title), escapeInline(string(data.title))];
    case 'bookmark':
    case 'embed':
    case 'link_preview': {
      const address = string(data.url);
      const url = destination(address);
      return [
        [caption, address].filter(Boolean).join(' '),
        url ? '[' + (mdCaption || type) + '](' + url + ')' : mdCaption,
      ];
    }
    case 'paragraph':
      return [text, md];
    default: {
      const label = text || caption || string(data.title) || plain(data.title);
      return [label, md || mdCaption || escapeInline(label || '[' + type + ']')];
    }
  }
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
  const [text, fragment] = renderBlock(type, payload, asset);
  return {
    block: {
      block_id: id,
      page_id: page,
      parent_block_id: parentBlockId === null ? null : normalizeId(parentBlockId),
      position,
      block_type: type,
      plain_text: text,
      markdown_fragment: fragment,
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
        const address = typeof url === 'string' ? url.split(/[?#]/, 1)[0] : url;
        return [key, stableContent({ ...extra, url: address })];
      }
      return [key, stableContent(obj[key])];
    }),
  );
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
  const status = page.in_trash || page.archived ? 'archived' : 'active';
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
      last_edited_time: string(page.last_edited_time),
      content_hash,
      synced_at: syncedAt,
      raw_properties: properties,
    },
    blocks,
    media_assets,
  };
}
