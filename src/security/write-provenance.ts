import { normalizeId, NOTION_ID_PATTERN, type PageFields } from '../domain/types.js';
import type { AstBlock, AstSpan } from '../notion/ast.js';
import { parseMarkdown } from '../notion/markdown-codec.js';
import type { WriteTrust } from './memory-trust.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

/** Snapshot the reference list once, then resolve its current provenance at each write boundary. */
export function contentProvenance(
  fields: Pick<PageFields, 'blocks' | 'markdown' | 'kind' | 'title'>,
) {
  const pages = new Set<string>();
  const blocks = new Set<string>();
  let external =
    fields.kind === 'resource' ||
    fields.kind === 'media' ||
    !!fields.blocks?.some((block) => 'url' in block);
  const inspectLink = (href: string) => {
    const url = URL.canParse(href) ? new URL(href) : null;
    const id =
      url?.protocol === 'https:' && ['www.notion.so', 'notion.so'].includes(url.hostname)
        ? url.pathname.match(
            /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i,
          )?.[1]
        : undefined;
    if (id) {
      pages.add(normalizeId(id));
      if (url?.hash) {
        const blockId = url.hash.slice(1);
        if (NOTION_ID_PATTERN.test(blockId)) blocks.add(normalizeId(blockId));
        else external = true;
      }
    } else external = true;
  };
  const inspectText = (text: string) => {
    if (/<\/?untrusted_external_memory\b/i.test(text)) external = true;
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>"']+/gi))
      inspectLink(url.replace(/[.,;!?\])}]+$/g, ''));
  };
  const inspectSpan = (span: AstSpan) => {
    if (span.type === 'mention' && span.mention.type === 'page') pages.add(span.mention.pageId);
    if (span.type === 'text') {
      if (span.href) inspectLink(span.href);
      inspectText(span.text);
    }
  };
  const visit = (node: AstBlock) => {
    if ('url' in node) external = true;
    if ('rich_text' in node) node.rich_text.forEach(inspectSpan);
    if ('caption' in node) node.caption.forEach(inspectSpan);
    if (node.type === 'table_row') node.cells.forEach((cell) => cell.forEach(inspectSpan));
    node.children.forEach(visit);
  };
  if (fields.title) inspectText(fields.title);
  for (const block of fields.blocks ?? []) if ('text' in block) inspectText(block.text);
  if (fields.markdown && !external) parseMarkdown(fields.markdown).forEach(visit);
  return (store: Pick<SqliteStore, 'assets' | 'memory'>): WriteTrust => {
    if (external) return 'external_untrusted';
    for (const id of pages) {
      const trust = store.memory.get(id)?.trust_tier;
      if (!trust || trust === 'external_untrusted') return 'external_untrusted';
    }
    for (const block of blocks) if (store.assets.getByBlock(block)) return 'external_untrusted';
    return 'agent_inferred';
  };
}
