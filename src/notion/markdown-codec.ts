import { normalizeId, type Block } from '../domain/types.js';
import type { AstBlock, AstSpan, Json } from './ast.js';
import { astFromBlocks, plainSpans } from './ast.js';
import { parseInline, renderInline } from './inline-codec.js';

type MediaNode = Extract<AstBlock, { hosting_type: string }>;
const mediaTypes = new Set(['image', 'audio', 'video', 'pdf', 'file']);
const mediaLine = /^!(image|audio|video|pdf|file|bookmark|embed)?\[(.*)\]\((.*)\)$/;
const readonlyLine = /^<!-- notion:readonly-block type="([a-zA-Z0-9_-]+)" id="([^"]+)" -->$/;
const metaLine = /^<!-- notion:attrs (.+) -->$/;
const listLine = /^(?:([-+*])|(\d+[.)])) (?:\[([ xX])\] )?(.*)$/;
const fenceLine = /^(\x60{3,}|~{3,})(.*)$/;
const headingLine = /^(#{1,3})(?: (.*)|$)/;
const tableDelimiter = /^\s*:?-{3,}:?\s*$/;

/** Memory citations stay usable after a signed origin URL expires. */
export function renderMemoryMarkdown(blocks: Block[]) {
  const ast = astFromBlocks(blocks);
  const pending = [...ast];
  while (pending.length) {
    const node = pending.pop()!;
    if ('hosting_type' in node && node.id) node.url = 'notion://asset/' + node.id;
    for (const child of node.children) pending.push(child);
  }
  return renderMarkdown(ast);
}

function inline(spans: readonly AstSpan[]): string {
  return renderInline(spans)
    .replace(/&(?=amp;|lt;br&gt;|#13;)/g, '&amp;')
    .replaceAll('<br>', '&lt;br&gt;')
    .replaceAll('\r', '&#13;')
    .replaceAll('\n', '<br>');
}

function spans(text: string): AstSpan[] {
  return parseInline(
    text
      .replaceAll('<br>', '\n')
      .replaceAll('&#13;', '\r')
      .replaceAll('&lt;br&gt;', '<br>')
      .replaceAll('&amp;', '&'),
  );
}

// Escape carriage returns only when a native fenced value actually contains them.
function fencedText(value: string, attrs: Json): string {
  if (!value.includes('\r')) return value;
  attrs.preserve_cr = true;
  return value.replaceAll('\\', '\\\\').replaceAll('\r', '\\r');
}

function readFencedText(value: string, attrs: Json): string {
  return attrs.preserve_cr === true
    ? value.replace(/\\(\\|r)/g, (_, encoded: string) => (encoded === 'r' ? '\r' : '\\'))
    : value;
}

function metadata(value: Json): string {
  return (
    '<!-- notion:attrs ' +
    JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') +
    ' -->'
  );
}

function row(cells: AstSpan[][]): string {
  return (
    '| ' +
    cells
      .map((cell) => {
        const value = inline(cell).replaceAll('\\', '\\\\').replaceAll('|', '\\|');
        return /^\s|\s$/.test(value) ? '<p>' + value + '</p>' : value;
      })
      .join(' | ') +
    ' |'
  );
}

function splitRow(line: string): string[] {
  let raw = line.trim();
  if (raw.startsWith('|')) raw = raw.slice(1);
  if (raw.endsWith('|') && !/\\\|$/.test(raw)) raw = raw.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (ch === '\\' && (next === '\\' || next === '|')) {
      current += next;
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function indent(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => (line ? '  ' + line : ''))
    .join('\n');
}

function structured(line: string): boolean {
  return (
    !line ||
    /^\s|^<p>|^<!-- notion:|^<details>|^<summary>|^<\/details>|^:caption(?: |$)|^>|^\$\$|^\||^---$|^(\*\s*){3,}$/.test(
      line,
    ) ||
    headingLine.test(line) ||
    listLine.test(line) ||
    fenceLine.test(line) ||
    mediaLine.test(line)
  );
}

function renderNode(node: AstBlock, includeChildren: boolean): string {
  const attrs: Json = {};
  if ('color' in node && node.color && node.color !== 'default') attrs.color = node.color;
  const text = 'rich_text' in node ? inline(node.rich_text) : '';
  let body: string;
  let ownChildren = false;
  switch (node.type) {
    case 'paragraph':
      body = structured(text) ? '<p>' + text + '</p>' : text;
      break;
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
      if (node.is_toggleable) attrs.is_toggleable = true;
      body = '#'.repeat(Number(node.type.slice(-1))) + ' ' + text;
      break;
    case 'quote':
      body = '> ' + text;
      break;
    case 'bulleted_list_item':
      body = '- ' + text;
      break;
    case 'numbered_list_item':
      body = '1. ' + text;
      break;
    case 'to_do':
      body = (node.checked ? '- [x] ' : '- [ ] ') + text;
      break;
    case 'toggle': {
      ownChildren = true;
      const children = includeChildren ? renderMarkdown(node.children) : '';
      body =
        '<details><summary>' +
        text +
        '</summary>\n' +
        (children ? '\n' + indent(children) + '\n\n' : '') +
        '</details>';
      break;
    }
    case 'callout': {
      const icon = node.icon?.type === 'emoji' ? String(node.icon.emoji) : '';
      if (node.icon?.type === 'file') {
        if (!node.id) throw new Error('A hosted callout icon requires its Notion block ID');
        attrs.id = normalizeId(node.id);
        attrs.icon = { type: 'file' };
      } else if (node.icon && !icon) attrs.icon = node.icon;
      const kind = node.color === 'yellow_background' ? 'WARNING' : 'NOTE';
      body = '> [!' + kind + ']' + (icon ? ' ' + icon : '') + '\n> ' + text;
      break;
    }
    case 'divider':
      body = '---';
      break;
    case 'equation': {
      const value = fencedText(node.expression, attrs);
      let size = 2;
      for (const match of value.matchAll(/^[$]{2,}$/gm)) size = Math.max(size, match[0].length + 1);
      const fence = '$'.repeat(size);
      body = fence + '\n' + value + '\n' + fence;
      break;
    }
    case 'code': {
      const rich = node.rich_text.some(
        (span) => span.type !== 'text' || span.href || Object.keys(span.annotations ?? {}).length,
      );
      if (rich) attrs.formatted_code = true;
      const value = fencedText(
        rich ? renderInline(node.rich_text) : plainSpans(node.rich_text),
        attrs,
      );
      let size = 3;
      for (const match of value.matchAll(/\x60+/g)) size = Math.max(size, match[0].length + 1);
      const fence = String.fromCharCode(96).repeat(size);
      body =
        fence + (node.language === 'plain text' ? '' : node.language) + '\n' + value + '\n' + fence;
      if (node.caption.length) body += '\n:caption ' + inline(node.caption);
      break;
    }
    case 'table': {
      ownChildren = true;
      if (!includeChildren || !node.children.length) return '';
      if (!node.has_column_header) attrs.has_column_header = false;
      if (node.has_row_header) attrs.has_row_header = true;
      const rows = node.children.map((child) => {
        if (child.type !== 'table_row' || child.cells.length !== node.table_width)
          throw new Error('Invalid Notion table dimensions');
        return row(child.cells);
      });
      const first = node.has_column_header ? rows.shift()! : '|' + ' |'.repeat(node.table_width);
      body = [first, '|' + ' --- |'.repeat(node.table_width), ...rows].join('\n');
      break;
    }
    case 'table_row':
      body = row(node.cells);
      break;
    case 'readonly':
      // Rows of a protected table remain visible in its native outline. The single marker
      // represents the entire table subtree when round-tripping through Markdown.
      ownChildren = node.original_type === 'table';
      if (!node.id || !/^[a-zA-Z0-9_-]+$/.test(node.original_type))
        throw new Error('Readonly block requires native type and ID');
      body =
        '<!-- notion:readonly-block type="' +
        node.original_type +
        '" id="' +
        normalizeId(node.id) +
        '" -->';
      break;
    case 'image':
    case 'audio':
    case 'video':
    case 'file':
    case 'pdf':
    case 'bookmark':
    case 'embed': {
      let url = node.url;
      if ('hosting_type' in node) {
        if (node.name !== undefined) attrs.name = node.name;
        if (node.hosting_type === 'notion_hosted') {
          const id = node.id ?? node.asset_id;
          if (!id) throw new Error('Hosted media requires its Notion block ID');
          url = 'notion://asset/' + normalizeId(id);
        }
      }
      body =
        '!' +
        (node.type === 'image' ? '' : node.type) +
        '[' +
        inline(node.caption) +
        '](<' +
        url +
        '>)';
      break;
    }
  }
  if (Object.keys(attrs).length) body = metadata(attrs) + '\n' + body;
  if (includeChildren && !ownChildren && node.children.length)
    body += '\n' + indent(renderMarkdown(node.children));
  return body;
}

export function renderBlockFragment(node: AstBlock): string {
  return renderNode(node, false);
}

export function renderMarkdown(blocks: readonly AstBlock[]): string {
  return blocks.map((block) => renderNode(block, true)).join('\n\n');
}

interface Cursor {
  lines: string[];
  at: number;
}

function indented(cursor: Cursor): string[] {
  let start = cursor.at;
  while (start < cursor.lines.length && !cursor.lines[start]) start++;
  const padding = cursor.lines[start]?.match(/^ {2,}/)?.[0].length;
  if (!padding) return [];
  const prefix = ' '.repeat(padding);
  const nested: string[] = [];
  cursor.at = start;
  while (cursor.at < cursor.lines.length) {
    const line = cursor.lines[cursor.at]!;
    if (line && !line.startsWith(prefix)) break;
    nested.push(line.slice(padding));
    cursor.at++;
  }
  return nested;
}

function media(match: RegExpMatchArray, attrs: Json): AstBlock {
  const type = match[1] || 'image';
  const caption = spans(match[2]!);
  const destination = match[3]!;
  const url =
    destination.startsWith('<') && destination.endsWith('>')
      ? destination.slice(1, -1)
      : destination;
  const named = typeof attrs.name === 'string' ? { name: attrs.name } : {};
  const hosted = /^notion:\/\/asset\/(.+)$/i.exec(url);
  if (hosted && mediaTypes.has(type)) {
    const id = normalizeId(hosted[1]!);
    return {
      type: type as MediaNode['type'],
      id,
      asset_id: id,
      url: '',
      hosting_type: 'notion_hosted',
      caption,
      ...named,
      children: [],
    };
  }
  if (!/^https?:\/\//i.test(url))
    throw new Error('Expected an HTTP(S) URL or a registered Notion asset reference');
  if (type === 'bookmark' || type === 'embed') return { type, url, caption, children: [] };
  return {
    type: type as MediaNode['type'],
    hosting_type: 'external',
    url,
    caption,
    ...named,
    children: [],
  };
}

function parseTable(cursor: Cursor, first: string, attrs: Json): AstBlock {
  const header = splitRow(first);
  const delims = splitRow(cursor.lines[cursor.at++]!);
  if (header.length !== delims.length || !delims.every((cell) => tableDelimiter.test(cell)))
    throw new Error('Invalid Markdown table separator');
  const hasHeader = attrs.has_column_header !== false;
  const data = hasHeader ? [header] : [];
  while (cursor.lines[cursor.at]?.includes('|') && !/^\s/.test(cursor.lines[cursor.at]!))
    data.push(splitRow(cursor.lines[cursor.at++]!));
  const children = data.map((cells) => {
    if (cells.length !== header.length) throw new Error('Inconsistent Markdown table width');
    return {
      type: 'table_row' as const,
      cells: cells.map((cell) =>
        spans(cell.startsWith('<p>') && cell.endsWith('</p>') ? cell.slice(3, -4) : cell),
      ),
      children: [],
    };
  });
  if (!children.length) throw new Error('A Notion table requires at least one data row');
  return {
    type: 'table',
    has_column_header: hasHeader,
    has_row_header: attrs.has_row_header === true,
    table_width: header.length,
    children,
  };
}

function parseFence(cursor: Cursor, opening: RegExpMatchArray, attrs: Json): AstBlock {
  const fence = opening[1]!;
  const closing = new RegExp('^' + fence[0]! + '{' + fence.length + ',} *$');
  const lines: string[] = [];
  while (cursor.at < cursor.lines.length && !closing.test(cursor.lines[cursor.at]!))
    lines.push(cursor.lines[cursor.at++]!);
  if (cursor.at >= cursor.lines.length) throw new Error('Unclosed Markdown code fence');
  cursor.at++;
  const value = readFencedText(lines.join('\n'), attrs);
  const captionLine = cursor.lines[cursor.at];
  let caption: AstSpan[] = [];
  if (captionLine?.startsWith(':caption ')) {
    caption = spans(captionLine.slice(9));
    cursor.at++;
  }
  return {
    type: 'code',
    language: opening[2]!.trim() || 'plain text',
    rich_text: attrs.formatted_code
      ? parseInline(value)
      : value
        ? [{ type: 'text', text: value }]
        : [],
    caption,
    children: [],
  };
}

function parseNode(cursor: Cursor, line: string, attrs: Json): AstBlock {
  const children: AstBlock[] = [];
  const color =
    typeof attrs.color === 'string' && attrs.color !== 'default' ? { color: attrs.color } : {};
  const fence = line.match(fenceLine);
  if (fence) return parseFence(cursor, fence, attrs);
  if (/^[$]{2,}$/.test(line)) {
    const start = cursor.at;
    while (cursor.at < cursor.lines.length && cursor.lines[cursor.at] !== line) cursor.at++;
    if (cursor.at >= cursor.lines.length) throw new Error('Unclosed equation block');
    return {
      type: 'equation',
      expression: readFencedText(cursor.lines.slice(start, cursor.at++).join('\n'), attrs),
      children,
    };
  }
  if (line.startsWith('$$') && line.endsWith('$$') && line.length >= 4)
    return { type: 'equation', expression: line.slice(2, -2), children };
  if (line === '---' || /^(\*\s*){3,}$/.test(line)) return { type: 'divider', children };
  if (line.startsWith('<details>')) {
    let summary = line.slice('<details>'.length);
    if (!summary) {
      while (!cursor.lines[cursor.at] && cursor.at < cursor.lines.length) cursor.at++;
      summary = cursor.lines[cursor.at++] ?? '';
    }
    const match = /^<summary>(.*)<\/summary>$/.exec(summary);
    if (!match) throw new Error('A toggle needs a <summary> line');
    const nested = indented(cursor);
    if (nested.length) children.push(...parseMarkdown(nested.join('\n')));
    children.push(...parseSequence(cursor, true));
    return { type: 'toggle', rich_text: spans(match[1]!), ...color, children };
  }
  const readonly = line.match(readonlyLine);
  if (readonly)
    return {
      type: 'readonly',
      original_type: readonly[1]!,
      id: normalizeId(readonly[2]!),
      children,
    };
  if (line.startsWith('<!-- notion:')) throw new Error('Invalid Notion block marker');
  const heading = line.match(headingLine);
  if (heading) {
    const type = (['heading_1', 'heading_2', 'heading_3'] as const)[heading[1]!.length - 1]!;
    return {
      type,
      rich_text: spans(heading[2] ?? ''),
      ...color,
      ...(attrs.is_toggleable === true ? { is_toggleable: true } : {}),
      children,
    };
  }
  const list = line.match(listLine);
  if (list) {
    if (list[3] !== undefined)
      return {
        type: 'to_do',
        checked: list[3].toLowerCase() === 'x',
        rich_text: spans(list[4]!),
        ...color,
        children,
      };
    return {
      type: list[1] ? 'bulleted_list_item' : 'numbered_list_item',
      rich_text: spans(list[4]!),
      ...color,
      children,
    };
  }
  if (/^>(?: |$)/.test(line)) {
    const body = [line.replace(/^> ?/, '')];
    while (/^>(?: |$)/.test(cursor.lines[cursor.at] ?? ''))
      body.push(cursor.lines[cursor.at++]!.replace(/^> ?/, ''));
    const alert = /^\[!(NOTE|WARNING|CALLOUT|TIP|CAUTION|IMPORTANT)\](?: (.*))?$/i.exec(body[0]!);
    if (alert) {
      const icon =
        attrs.icon && typeof attrs.icon === 'object' && !Array.isArray(attrs.icon)
          ? (attrs.icon as Json)
          : alert[2]
            ? { type: 'emoji', emoji: alert[2] }
            : undefined;
      const warning = alert[1]!.toUpperCase() === 'WARNING' ? { color: 'yellow_background' } : {};
      let id: string | undefined;
      if (icon?.type === 'file') {
        if (typeof attrs.id !== 'string' || Object.keys(icon).some((k) => k !== 'type')) {
          throw new Error('A hosted callout icon requires a stable block reference');
        }
        id = normalizeId(attrs.id);
      }
      return {
        type: 'callout',
        ...(id ? { id } : {}),
        rich_text: spans(body.slice(1).join('\n')),
        ...warning,
        ...color,
        ...(icon ? { icon } : {}),
        children,
      };
    }
    return { type: 'quote', rich_text: spans(body.join('\n')), ...color, children };
  }
  const attachment = line.match(mediaLine);
  if (attachment) return media(attachment, attrs);
  if (
    line.includes('|') &&
    cursor.lines[cursor.at]?.includes('|') &&
    splitRow(cursor.lines[cursor.at]!).every((cell) => tableDelimiter.test(cell))
  )
    return parseTable(cursor, line, attrs);
  if (line.startsWith('<p>') && line.endsWith('</p>'))
    return { type: 'paragraph', rich_text: spans(line.slice(3, -4)), ...color, children };
  const content = [line];
  while (cursor.at < cursor.lines.length && !structured(cursor.lines[cursor.at]!))
    content.push(cursor.lines[cursor.at++]!);
  return { type: 'paragraph', rich_text: spans(content.join('\n')), ...color, children };
}

function parseSequence(cursor: Cursor, insideToggle: boolean): AstBlock[] {
  const result: AstBlock[] = [];
  while (cursor.at < cursor.lines.length) {
    let line = cursor.lines[cursor.at++]!;
    if (!line.trim()) continue;
    if (line === '</details>') {
      if (!insideToggle) throw new Error('Unexpected </details>');
      return result;
    }
    const marker = line.match(metaLine);
    let attrs: Json = {};
    if (marker) {
      const value: unknown = JSON.parse(marker[1]!);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid Notion attributes');
      attrs = value as Json;
      line = cursor.lines[cursor.at++] ?? '';
      if (!line) throw new Error('Notion attributes require a block');
    }
    const node = parseNode(cursor, line, attrs);
    const nested = indented(cursor);
    if (nested.length) node.children.push(...parseMarkdown(nested.join('\n')));
    result.push(node);
  }
  if (insideToggle) throw new Error('Unclosed <details> toggle');
  return result;
}

export function parseMarkdown(markdown: string): AstBlock[] {
  return parseSequence({ lines: markdown.replace(/\r\n/g, '\n').split('\n'), at: 0 }, false);
}
