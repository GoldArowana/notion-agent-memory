import { createHash } from 'node:crypto';
import { canonicalHash, NOTION_ID_PATTERN, normalizeId } from '../domain/types.js';
import { salvageLegacyPage, type SalvagedMemory } from './legacy-salvage.js';
import { matchesGeneratedCopy } from './bootstrap-reading-copy.js';
import type { BootstrapRequest, NotionObject } from './bootstrap-api.js';

// The old project generated a second, readable database and directories over linked views.
// Recognize its complete schema and template; ordinary databases can have similar titles.
const columns = {
  标题: 'title',
  原始ID: 'rich_text',
  原始版本: 'rich_text',
  原始记录: 'url',
  正文校验: 'rich_text',
  同步说明: 'rich_text',
  同步时间: 'date',
  主题: 'select',
  性质: 'select',
  时效: 'select',
  事实日期: 'date',
};
const template = [
  '从下面的列表选择一条记忆，直接阅读正文。',
  '先看“性质”和“时效”：事实来自已保存记录，推断需要另行验证；事实快照不是实时状态。事实日期没有明确来源时留空，不能用同步时间代替。',
];
const text = (runs: NotionObject[] | undefined) =>
  Array.isArray(runs) ? runs.map((r) => r.plain_text ?? r.text?.content ?? '').join('') : '';

export function isReadingSource(source: NotionObject) {
  return (
    Object.keys(source.properties ?? {}).length === Object.keys(columns).length &&
    Object.entries(columns).every(([key, type]) => source.properties?.[key]?.type === type)
  );
}

export async function readingEdition(
  request: BootstrapRequest,
  page: NotionObject,
  blocks: NotionObject[],
  canonical: NotionObject,
  source: SalvagedMemory,
) {
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  const saved = text(page.properties?.正文校验?.rich_text);
  let evidence = source;
  // The v0 writer hashed Notion's exact Markdown v1 serialization for schema 1.
  // It is evidence for this comparison only. The imported note keeps its native AST.
  if (
    digest(source.markdown) !== saved &&
    source.format === 'native' &&
    canonical.properties?.SchemaVersion?.number === 1
  ) {
    const id = normalizeId(canonical.id);
    try {
      const md = await request('GET', 'pages/' + id + '/markdown?markdown_version=v1');
      if (
        typeof md.markdown !== 'string' ||
        Buffer.byteLength(md.markdown) > 1048576 ||
        md.truncated !== false ||
        !Array.isArray(md.unknown_block_ids) ||
        md.unknown_block_ids.length ||
        (md.warnings !== undefined && (!Array.isArray(md.warnings) || md.warnings.length)) ||
        (md.id !== undefined && normalizeId(md.id) !== id)
      )
        return 'unverified';
      const after = await request('GET', 'pages/' + id);
      if (
        after.object !== 'page' ||
        normalizeId(after.id) !== id ||
        after.in_trash ||
        after.archived ||
        after.parent?.type !== 'data_source_id' ||
        normalizeId(after.parent.data_source_id) !== normalizeId(canonical.parent.data_source_id) ||
        after.last_edited_time !== canonical.last_edited_time ||
        canonicalHash(after.properties) !== canonicalHash(canonical.properties)
      )
        return 'unverified';
      evidence = { ...source, markdown: md.markdown };
    } catch {
      return 'unverified';
    }
  }
  if (digest(evidence.markdown) !== saved) return 'distinct';
  if (matchesGeneratedCopy(page, blocks, canonical, evidence)) return 'duplicate';
  // A rendering difference in the old rich wrapper may be either cosmetic or human-authored.
  if (blocks[0]?.type === 'callout' || blocks.at(-1)?.type === 'toggle') return 'unverified';
  const copy = salvageLegacyPage(page, blocks);
  return copy.status === 'ready' &&
    copy.title === source.title &&
    canonicalHash(copy.blocks) === canonicalHash(source.blocks)
    ? 'duplicate'
    : 'distinct';
}

export function projectionOrigin(page: NotionObject): string | null {
  const p = page.properties,
    origin = text(p?.原始ID?.rich_text);
  if (
    !NOTION_ID_PATTERN.test(origin) ||
    !/^[0-9a-f]{64}$/iu.test(text(p?.原始版本?.rich_text)) ||
    !/^[0-9a-f]{64}$/iu.test(text(p?.正文校验?.rich_text)) ||
    !p?.原始记录?.url
  )
    return null;
  try {
    const url = new URL(p.原始记录.url);
    const id = url.pathname
      .split('/')
      .pop()
      ?.match(/[0-9a-f]{32}$/iu)?.[0];
    return url.protocol === 'https:' &&
      ['notion.so', 'www.notion.so'].includes(url.hostname) &&
      id &&
      normalizeId(id) === normalizeId(origin)
      ? normalizeId(origin)
      : null;
  } catch {
    return null;
  }
}

function directoryParagraph(block: NotionObject | undefined, line: string) {
  const p = block?.paragraph;
  return (
    block?.type === 'paragraph' &&
    !block.has_children &&
    (!p?.color || p.color === 'default') &&
    Array.isArray(p?.rich_text) &&
    p.rich_text.every(
      (r: NotionObject) =>
        r.type === 'text' &&
        !r.href &&
        !r.text?.link &&
        typeof r.text?.content === 'string' &&
        (r.plain_text === undefined || r.plain_text === r.text.content) &&
        Object.entries(r.annotations ?? {}).every(([k, v]) =>
          k === 'color' ? v === 'default' : v === false,
        ),
    ) &&
    text(p.rich_text) === line
  );
}

export async function isReadingDirectory(
  request: BootstrapRequest,
  page: NotionObject,
  blocks: NotionObject[],
  sources: ReadonlySet<string>,
) {
  if (
    !sources.size ||
    blocks.length !== 3 ||
    !template.every((line, i) => directoryParagraph(blocks[i], line)) ||
    blocks[2]?.type !== 'child_database'
  )
    return false;
  const viewId = normalizeId(blocks[2].id);
  const db = await request('GET', 'databases/' + viewId);
  return (
    db.object === 'database' &&
    db.is_inline === true &&
    !db.in_trash &&
    !db.archived &&
    !db.is_archived &&
    normalizeId(db.id) === viewId &&
    db.parent?.type === 'page_id' &&
    normalizeId(db.parent.page_id) === normalizeId(page.id) &&
    db.data_sources?.length === 1 &&
    sources.has(normalizeId(db.data_sources[0].id))
  );
}
