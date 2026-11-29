import { normalizeId, type Block, type Modality } from '../domain/types.js';
import { companionMediaId } from './companion-marker.js';

export type Json = Record<string, unknown>;
export interface AstAnnotations {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  color?: string;
}
export type AstMention =
  | { type: 'page'; pageId: string }
  | { type: 'date'; start: string; end?: string; time_zone?: string };
export type AstSpan = (
  | { type: 'text'; text: string; href?: string }
  | { type: 'equation'; expression: string }
  | { type: 'mention'; mention: AstMention; text: string }
) & { annotations?: AstAnnotations };
interface Base {
  id?: string;
  children: AstBlock[];
}
export type AstBlock = Base &
  (
    | {
        type: 'paragraph' | 'quote' | 'bulleted_list_item' | 'numbered_list_item' | 'toggle';
        rich_text: AstSpan[];
        color?: string;
      }
    | {
        type: 'heading_1' | 'heading_2' | 'heading_3';
        rich_text: AstSpan[];
        color?: string;
        is_toggleable?: boolean;
      }
    | { type: 'to_do'; rich_text: AstSpan[]; checked: boolean; color?: string }
    | { type: 'callout'; rich_text: AstSpan[]; icon?: Json; color?: string }
    | { type: 'divider' }
    | { type: 'equation'; expression: string }
    | { type: 'code'; rich_text: AstSpan[]; language: string; caption: AstSpan[] }
    | { type: 'table'; table_width: number; has_column_header: boolean; has_row_header: boolean }
    | { type: 'table_row'; cells: AstSpan[][] }
    | {
        type: Modality;
        hosting_type: 'notion_hosted' | 'external';
        url: string;
        caption: AstSpan[];
        asset_id?: string;
        url_expires_at?: string;
        name?: string;
      }
    | { type: 'bookmark' | 'embed'; url: string; caption: AstSpan[] }
    | { type: 'readonly'; original_type: string; raw?: Json }
  );

function object(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function annotations(value: unknown): AstAnnotations | undefined {
  const input = object(value);
  const result: AstAnnotations = {};
  for (const flag of ['bold', 'italic', 'strikethrough', 'underline', 'code'] as const) {
    if (input[flag] === true) result[flag] = true;
  }
  if (typeof input.color === 'string' && input.color !== 'default') result.color = input.color;
  return Object.keys(result).length ? result : undefined;
}

/** Plain text split into runs by Notion or Markdown delimiters has one canonical representation. */
export function normalizeSpans(spans: readonly AstSpan[]): AstSpan[] {
  const output: AstSpan[] = [];
  for (const span of spans) {
    const { annotations: marks, ...contents } = span;
    const style = annotations(marks);
    const previous = output.at(-1);
    if (contents.type === 'text' && !contents.text) continue;
    if (
      contents.type === 'text' &&
      previous?.type === 'text' &&
      previous.href === contents.href &&
      JSON.stringify(previous.annotations) === JSON.stringify(style)
    ) {
      previous.text += contents.text;
    } else {
      output.push(style ? { ...contents, annotations: style } : contents);
    }
  }
  return output;
}

export function plainSpans(spans: readonly AstSpan[]): string {
  return spans.map((span) => (span.type === 'equation' ? span.expression : span.text)).join('');
}

class UnrepresentableSpan extends Error {}

export function readRichText(value: unknown): AstSpan[] {
  return normalizeSpans(
    array(value).map((value): AstSpan => {
      const run = object(value);
      const flags = object(run.annotations);
      if (
        Object.keys(flags).some(
          (key) =>
            !['bold', 'italic', 'strikethrough', 'underline', 'code', 'color'].includes(key) &&
            flags[key],
        )
      ) {
        throw new UnrepresentableSpan('Unsupported rich text annotation');
      }
      const marks = annotations(flags);
      const decorated = marks ? { annotations: marks } : {};
      if (run.type === 'equation') {
        return {
          type: 'equation',
          expression: string(object(run.equation).expression),
          ...decorated,
        };
      }
      if (run.type === 'mention') {
        const mention = object(run.mention);
        const label = string(run.plain_text);
        if (mention.type === 'page') {
          const pageId = normalizeId(string(object(mention.page).id));
          return {
            type: 'mention',
            mention: { type: 'page', pageId },
            text: label || pageId,
            ...decorated,
          };
        }
        if (mention.type === 'date') {
          const date = object(mention.date);
          const start = string(date.start);
          return {
            type: 'mention',
            mention: {
              type: 'date',
              start,
              ...(date.end ? { end: string(date.end) } : {}),
              ...(date.time_zone ? { time_zone: string(date.time_zone) } : {}),
            },
            text: label || start,
            ...decorated,
          };
        }
        throw new UnrepresentableSpan('Unsupported Notion mention');
      }
      // Some read adapters supply the visible plain_text only.
      if (run.type !== 'text' && run.type !== undefined)
        throw new UnrepresentableSpan('Unsupported rich text variant');
      const body = object(run.text);
      const href = string(object(body.link).url) || string(run.href);
      return {
        type: 'text',
        text: string(body.content ?? run.plain_text),
        ...(href ? { href } : {}),
        ...decorated,
      };
    }),
  );
}

export function nativeRichText(spans: readonly AstSpan[]): Json[] {
  const runs: Json[] = [];
  const add = (run: Json) => {
    if (runs.length >= 100) throw new Error('Notion accepts at most 100 rich text runs per field');
    runs.push(run);
  };
  for (const span of normalizeSpans(spans)) {
    const style = span.annotations ? { annotations: span.annotations } : {};
    if (span.type === 'text') {
      if (span.href && span.href.length > 2000)
        throw new Error('Notion link exceeds 2000 characters');
      for (let start = 0; start < span.text.length;) {
        let end = Math.min(start + 2000, span.text.length);
        const unit = span.text.charCodeAt(end - 1);
        if (
          end < span.text.length &&
          unit >= 0xd800 &&
          unit <= 0xdbff &&
          span.text.charCodeAt(end) >= 0xdc00 &&
          span.text.charCodeAt(end) <= 0xdfff
        )
          end--;
        add({
          type: 'text',
          text: {
            content: span.text.slice(start, end),
            ...(span.href ? { link: { url: span.href } } : {}),
          },
          ...style,
        });
        start = end;
      }
    } else if (span.type === 'equation') {
      if (span.expression.length > 1000)
        throw new Error('Notion inline equation exceeds 1000 characters');
      add({ type: 'equation', equation: { expression: span.expression }, ...style });
    } else {
      const mention = span.mention;
      const data =
        mention.type === 'page'
          ? { type: 'page', page: { id: normalizeId(mention.pageId) } }
          : {
              type: 'date',
              date: {
                start: mention.start,
                ...(mention.end ? { end: mention.end } : {}),
                ...(mention.time_zone ? { time_zone: mention.time_zone } : {}),
              },
            };
      add({ type: 'mention', mention: data, ...style });
    }
  }
  return runs;
}

/** Decode a single hydrated API or SQLite row. Unknown inline structures protect their owning block. */
export function nodeFromNative(id: string | undefined, type: string, payload: unknown): AstBlock {
  const data = object(payload);
  const base: Base = { children: [], ...(id ? { id: normalizeId(id) } : {}) };
  const color = data.color && data.color !== 'default' ? { color: string(data.color) } : {};
  const readonly = (): AstBlock => ({ ...base, type: 'readonly', original_type: type, raw: data });
  if (companionMediaId(type, data)) return readonly();
  try {
    switch (type) {
      case 'paragraph':
      case 'quote':
      case 'bulleted_list_item':
      case 'numbered_list_item':
      case 'toggle':
        return { ...base, type, rich_text: readRichText(data.rich_text), ...color };
      case 'heading_1':
      case 'heading_2':
      case 'heading_3':
        return {
          ...base,
          type,
          rich_text: readRichText(data.rich_text),
          ...color,
          ...(data.is_toggleable ? { is_toggleable: true } : {}),
        };
      case 'to_do':
        return {
          ...base,
          type,
          rich_text: readRichText(data.rich_text),
          ...color,
          checked: data.checked === true,
        };
      case 'callout': {
        const icon = object(data.icon);
        const iconType = icon.type ?? (icon.emoji ? 'emoji' : undefined);
        if (
          data.icon &&
          !['emoji', 'external', 'icon', 'custom_emoji', 'file'].includes(string(iconType))
        )
          return readonly();
        return {
          ...base,
          type,
          rich_text: readRichText(data.rich_text),
          ...color,
          ...(data.icon ? { icon: { ...icon, type: iconType } } : {}),
        };
      }
      case 'code':
        return {
          ...base,
          type,
          rich_text: readRichText(data.rich_text),
          language: string(data.language) || 'plain text',
          caption: readRichText(data.caption),
        };
      case 'divider':
        return { ...base, type };
      case 'equation':
        return { ...base, type, expression: string(data.expression) };
      case 'table':
        return {
          ...base,
          type,
          table_width: Number(data.table_width),
          has_column_header: data.has_column_header === true,
          has_row_header: data.has_row_header === true,
        };
      case 'table_row':
        return { ...base, type, cells: array(data.cells).map(readRichText) };
      case 'bookmark':
      case 'embed':
        return { ...base, type, url: string(data.url), caption: readRichText(data.caption) };
      case 'image':
      case 'audio':
      case 'video':
      case 'pdf':
      case 'file': {
        const hosted = data.type === 'file' || data.type === 'file_upload';
        if (!hosted && data.type !== 'external') return readonly();
        const file = object(hosted ? data.file : data.external);
        return {
          ...base,
          type,
          hosting_type: hosted ? 'notion_hosted' : 'external',
          url: string(file.url),
          caption: readRichText(data.caption),
          ...(base.id ? { asset_id: base.id } : {}),
          ...(file.expiry_time ? { url_expires_at: string(file.expiry_time) } : {}),
          ...(data.name ? { name: string(data.name) } : {}),
        };
      }
      default:
        return readonly();
    }
  } catch (error) {
    if (error instanceof UnrepresentableSpan) return readonly();
    throw error;
  }
}

export function astFromBlocks(rows: readonly Block[]): AstBlock[] {
  const byId = new Map<string, AstBlock>();
  const siblings = new Map<string | null, { id: string; position: number }[]>();
  for (const row of rows) {
    const node = nodeFromNative(row.block_id, row.block_type, row.rich_metadata);
    const id = node.id!;
    if (byId.has(id)) throw new Error('Duplicate block ID in page snapshot');
    byId.set(id, node);
    const parent = row.parent_block_id ? normalizeId(row.parent_block_id) : null;
    const group = siblings.get(parent) ?? [];
    group.push({ id, position: row.position });
    siblings.set(parent, group);
  }
  // A pipe table cannot represent a readonly cell. Protect the whole table while preserving its rows.
  for (const [id, node] of byId) {
    if (node.type !== 'table') continue;
    const group = siblings.get(id) ?? [];
    if (
      !group.length ||
      !Number.isInteger(node.table_width) ||
      node.table_width < 1 ||
      group.some(({ id }) => {
        const row = byId.get(id)!;
        return row.type !== 'table_row' || row.cells.length !== node.table_width;
      })
    ) {
      byId.set(id, {
        type: 'readonly',
        id,
        original_type: 'table',
        children: [],
        raw: {
          table_width: node.table_width,
          has_column_header: node.has_column_header,
          has_row_header: node.has_row_header,
        },
      });
    }
  }
  let roots: AstBlock[] = [];
  for (const [parent, group] of siblings) {
    const nodes = group.sort((a, b) => a.position - b.position).map(({ id }) => byId.get(id)!);
    if (parent === null) roots = nodes;
    else {
      const node = byId.get(parent);
      if (!node) throw new Error('Missing parent block in page snapshot');
      node.children = nodes;
    }
  }
  const stack = [...roots];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop()!;
    visited++;
    for (const child of node.children) stack.push(child);
  }
  if (visited !== byId.size) throw new Error('Cycle in page block hierarchy');
  return roots;
}

function httpUrl(value: string): string {
  if (value.length > 2000) throw new Error('Notion block URL exceeds 2000 characters');
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error('Expected an HTTP(S) block URL');
  return value;
}

function writableIcon(icon: Json, mode: 'create' | 'update'): Json | undefined {
  switch (icon.type ?? (icon.emoji ? 'emoji' : undefined)) {
    case 'emoji':
      return { type: 'emoji', emoji: string(icon.emoji) };
    case 'custom_emoji':
      return {
        type: 'custom_emoji',
        custom_emoji: { id: normalizeId(string(object(icon.custom_emoji).id)) },
      };
    case 'icon': {
      const data = object(icon.icon);
      return {
        type: 'icon',
        icon: { name: string(data.name), ...(data.color ? { color: string(data.color) } : {}) },
      };
    }
    case 'external':
      return { type: 'external', external: { url: httpUrl(string(object(icon.external).url)) } };
    case 'file':
      if (mode === 'update') return undefined;
      throw new Error('Cannot recreate a Notion-hosted callout icon');
    default:
      throw new Error('Unsupported Notion callout icon');
  }
}

/** Native writable fields only. Child placement and generated IDs belong to the reconciler. */
export function nativePayload(node: AstBlock, mode: 'create' | 'update'): Json {
  const color = 'color' in node ? (node.color ?? 'default') : 'default';
  switch (node.type) {
    case 'paragraph':
    case 'quote':
    case 'bulleted_list_item':
    case 'numbered_list_item':
    case 'toggle':
      return { rich_text: nativeRichText(node.rich_text), color };
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
      return {
        rich_text: nativeRichText(node.rich_text),
        color,
        is_toggleable: node.is_toggleable ?? false,
      };
    case 'to_do':
      return { rich_text: nativeRichText(node.rich_text), color, checked: node.checked };
    case 'callout': {
      const icon = node.icon ? writableIcon(node.icon, mode) : undefined;
      return { rich_text: nativeRichText(node.rich_text), color, ...(icon ? { icon } : {}) };
    }
    case 'divider':
      return {};
    case 'code':
      return {
        rich_text: nativeRichText(node.rich_text),
        language: node.language,
        caption: nativeRichText(node.caption),
      };
    case 'equation':
      return { expression: node.expression };
    case 'table':
      if (!Number.isInteger(node.table_width) || node.table_width < 1)
        throw new Error('Table width must be a positive integer');
      return {
        ...(mode === 'create' ? { table_width: node.table_width } : {}),
        has_column_header: node.has_column_header,
        has_row_header: node.has_row_header,
      };
    case 'table_row':
      return { cells: node.cells.map(nativeRichText) };
    case 'bookmark':
    case 'embed':
      return { url: httpUrl(node.url), caption: nativeRichText(node.caption) };
    case 'image':
    case 'audio':
    case 'video':
    case 'pdf':
    case 'file': {
      const caption = nativeRichText(node.caption);
      if (node.hosting_type === 'notion_hosted') {
        if (mode === 'create') throw new Error('Cannot re-upload a Notion-hosted media reference');
        return { caption };
      }
      return {
        type: 'external',
        external: { url: httpUrl(node.url) },
        caption,
        ...(node.type === 'file' && node.name ? { name: node.name } : {}),
      };
    }
    case 'readonly':
      throw new Error('Cannot serialize a readonly Notion block for mutation');
  }
}

export function nativeBlock(node: AstBlock): Json {
  return { object: 'block', type: node.type, [node.type]: nativePayload(node, 'create') };
}
