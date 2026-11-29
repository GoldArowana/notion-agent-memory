import { createHash } from 'node:crypto';
import { KINDS, normalizeId, type Source } from '../domain/types.js';
import type { NotionObject as Row } from './bootstrap-api.js';
import { nodeFromNative, plainSpans, readRichText, type AstBlock } from './ast.js';
import { parseMarkdown, renderMarkdown } from './markdown-codec.js';

export type SalvagedMemory = Pick<Source, 'title' | 'scope' | 'tags' | 'kind'> & {
  status: 'ready';
  tier: 'episodic' | 'semantic';
  markdown: string;
  blocks: AstBlock[];
  format: 'raw-markdown-v2' | 'markdown' | 'native';
};
export type SalvageResult = SalvagedMemory | { status: 'skip' | 'review'; reason: string };
const prefix = 'notion-memory:raw-markdown:';
const header =
  /^v2;encoding=base64;(?:sha256=([a-f0-9]{64})(?:;operation=([a-f0-9-]{32,36});request=([a-f0-9]{64}))?;?)?/;
const text = (runs: unknown) => plainSpans(readRichText(runs));
const prop = (p?: Row): string =>
  p?.select?.name ?? p?.status?.name ?? text(p?.title ?? p?.rich_text);
const skip = (reason: string) => ({ status: 'skip' as const, reason });
function reject(reason: string): never {
  throw new Error(reason);
}

function literal(runs: Row[] = []) {
  if (!Array.isArray(runs) || runs.length > 100) reject('Incomplete rich text');
  for (const r of runs) {
    const changed = r.plain_text !== undefined && r.plain_text !== r.text?.content;
    const styled = Object.entries(r.annotations ?? {}).some(
      ([k, v]) => v !== (k === 'color' ? 'default' : false),
    );
    if (r.type !== 'text' || typeof r.text?.content !== 'string') reject('Missing literal text');
    if (r.text.link || r.href || styled || changed) reject('Changed or formatted container text');
  }
  return runs.map((r) => r.text.content).join('');
}
function marked(b: Row) {
  return !!b.code && [b.code.caption, b.code.rich_text].some((x) => text(x).startsWith(prefix));
}

// Published v0.3.3 uses a caption and raw rich-text slices. Simple exports put both in the body.
function decode(blocks: Row[], props: Row) {
  const first = blocks[0];
  if (!first || !marked(first)) reject('Missing initial raw container');
  const caption = literal(first.code.caption),
    source = caption || literal(first.code.rich_text);
  const m = source.startsWith(prefix) && header.exec(source.slice(prefix.length));
  if (!m) reject('Unsupported container version');
  const [, hash, op, request] = m,
    tail = source.slice(prefix.length + m[0].length);
  if ((caption && tail) || /^(?:sha256|operation|request)=/.test(tail))
    reject('Invalid container header');
  if (
    op &&
    (normalizeId(op) !== normalizeId(prop(props.OperationId)) ||
      request !== prop(props.OperationHash))
  )
    reject('Operation binding differs');
  if (blocks.length > 1 && !hash) reject('Unbound continuation blocks');
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'code' || b.has_children || b.children?.length || b.archived || b.in_trash)
      reject('Mixed raw container');
    if (b.code.language && b.code.language !== 'plain text')
      reject('Unexpected container language');
    if (parts.length && literal(b.code.caption)) reject('Unexpected continuation caption');
    parts.push(b === first && !caption ? tail.replace(/^\r?\n/, '') : literal(b.code.rich_text));
  }
  const encoded = parts.join('');
  if (encoded.length > 200000) reject('Encoded body exceeds size limit');
  const bytes = Buffer.from(encoded, 'base64');
  if (!encoded || bytes.toString('base64') !== encoded) return skip('Malformed base64');
  if (hash && createHash('sha256').update(bytes).digest('hex') !== hash)
    reject('Body checksum differs');
  const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (markdown.length > 50000) reject('Decoded body exceeds size limit');
  return { markdown, format: 'raw-markdown-v2' as const };
}
function native(row: Row): AstBlock {
  const children = row.children ?? [];
  if (row.has_children && !children.length) reject('Unexpanded native children');
  if (marked(row)) reject('Unexpected nested raw container');
  const node = nodeFromNative(undefined, row.type, row[row.type]);
  if (node.type === 'readonly') reject('Unsupported native block');
  node.children = children.map(native);
  return node;
}

/** Caller supplies the fully paginated active block tree; ambiguous records retain their source. */
export function salvageLegacyPage(
  page: Row,
  blocks: Row[],
  options: { markdown?: string | Row } = {},
): SalvageResult {
  try {
    const p = page.properties ?? {},
      state = prop(p.Status).toLowerCase();
    if (page.archived || page.is_archived || page.in_trash || state === 'archived')
      return skip('Archived source');
    if (['database', 'data_source'].includes(page.object)) return skip('Database object');
    if (['system_dashboard', 'command_queue', 'test_fixture'].includes(prop(p['Record role'])))
      return skip('Administrative record');
    if (
      ['updating', 'pending'].includes(state) ||
      ((p.OperationId || p.CreationOperationId) && state && state !== 'active')
    )
      reject('Legacy record not confirmed active');
    if (blocks.length > 4096 || Buffer.byteLength(JSON.stringify(blocks)) > 1048576)
      reject('Oversized page');
    let markdown: string, format: SalvagedMemory['format'], ast: AstBlock[];
    const unmarkedEncoding = (b: Row) =>
      b.type === 'code' &&
      (!b.code.language || b.code.language === 'plain text') &&
      !text(b.code.caption) &&
      /^[A-Za-z0-9+/=]+$/.test(text(b.code.rich_text).replace(/[\r\n]/g, ''));
    if (blocks.some(marked)) {
      const decoded = decode(blocks, p);
      if ('status' in decoded) return decoded;
      ({ markdown, format } = decoded);
      ast = parseMarkdown(markdown);
    } else if (p.SchemaVersion?.number === 2 && blocks.length && blocks.every(unmarkedEncoding)) {
      reject('Unmarked code on a legacy page resembles an encoded body');
    } else if (options.markdown !== undefined) {
      const read =
        typeof options.markdown === 'string' ? { markdown: options.markdown } : options.markdown;
      if (read.truncated || read.unknown_block_ids?.length || read.warnings?.length)
        reject('Incomplete Notion Markdown');
      markdown = read.markdown;
      if (Buffer.byteLength(markdown) > 1048576) reject('Oversized Markdown');
      format = 'markdown';
      ast = parseMarkdown(markdown);
    } else {
      ast = blocks.map(native);
      markdown = renderMarkdown(ast);
      format = 'native';
    }
    if (!markdown.replaceAll('<p></p>', '').trim()) return skip('Empty source content');
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(markdown))
      reject('Binary controls in source');
    const title =
      prop(p.Name) ||
      prop(Object.values<Row>(p).find((x) => x.type === 'title')) ||
      text(page.title);
    if (!title.trim()) reject('Missing page title');
    const kind = (prop(p.Kind) || prop(p.Type)).toLowerCase();
    const tier = prop(p.Tier) || prop(p['Memory Tier']) || prop(p.Type);
    const names: string[] = (p.Tags?.multi_select ?? []).map((x: Row) =>
      typeof x.name === 'string' && x.name.trim() ? x.name : reject('Invalid tag'),
    );
    return {
      status: 'ready',
      title,
      scope: prop(p.Scope),
      tags: [...new Set([...names, 'legacy-import'])],
      kind: KINDS.find((k) => k === kind) ?? 'note',
      tier: tier.toLowerCase() === 'episodic' ? 'episodic' : 'semantic',
      markdown,
      format,
      blocks: ast,
    };
  } catch (error) {
    return {
      status: 'review',
      reason: error instanceof Error ? error.message : 'Unreadable source',
    };
  }
}
