import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { normalizeId } from '../domain/types.js';
import { readRichText, type AstBlock } from './ast.js';
import type { NotionObject } from './bootstrap-api.js';
import { parseInline } from './inline-codec.js';
import { parseMarkdown } from './markdown-codec.js';
import { salvageLegacyPage, type SalvagedMemory } from './legacy-salvage.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const span = (text: string) => ({ type: 'text' as const, text });
const paragraph = (text: string) => ({
  type: 'paragraph' as const,
  children: [],
  rich_text: [span(text)],
});
const literal = (runs: unknown) => {
  const spans = readRichText(runs);
  return spans.length === 1 && spans[0]?.type === 'text' && !spans[0].href && !spans[0].annotations
    ? spans[0].text
    : '';
};

/** A v0 revision includes the source properties and edit time, sorted using v0's key collation. */
function legacyRevision(page: NotionObject, markdown: string) {
  return sha(
    JSON.stringify(
      { updatedAt: page.last_edited_time, properties: page.properties, markdown },
      (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
    ),
  );
}

/** Validate the entire generated page. Never discard independent edits on the basis of a stored digest alone. */
export function matchesGeneratedCopy(
  page: NotionObject,
  blocks: NotionObject[],
  canonical: NotionObject,
  source: SalvagedMemory,
): boolean {
  try {
    const p = page.properties,
      id = normalizeId(canonical.id),
      url = 'https://www.notion.so/' + id.replaceAll('-', '');
    const digest = sha(source.markdown),
      revision = legacyRevision(canonical, source.markdown);
    if (
      p.原始记录?.url !== url ||
      literal(p.原始ID?.rich_text) !== id ||
      literal(p.原始版本?.rich_text) !== revision ||
      literal(p.正文校验?.rich_text) !== digest ||
      literal(p.标题?.title) !== source.title ||
      (source.kind !== 'fact' && source.kind !== 'inference')
    )
      return false;
    const copy = salvageLegacyPage(page, blocks);
    if (copy.status !== 'ready') return false;
    const header = copy.blocks[0],
      footer = copy.blocks.at(-1);
    if (header?.type !== 'callout' || footer?.type !== 'toggle' || footer.children.length !== 7)
      return false;
    const nature = source.kind === 'fact' ? '事实' : '推断',
      topic = p.主题?.select?.name,
      timing = p.时效?.select?.name;
    const factDate = source.markdown.match(
      /(?:事实快照核验时间|事实核验|核验时间|核验日期|事实核对时间)\s*[：:]\s*(\d{4}-\d{2}-\d{2})/u,
    )?.[1];
    if (
      typeof topic !== 'string' ||
      !topic ||
      nature !== p.性质?.select?.name ||
      (factDate ? timing !== '事实快照' : !['待核实', '背景资料'].includes(timing)) ||
      (p.事实日期?.date?.start ?? undefined) !== factDate ||
      p.事实日期?.date?.end ||
      p.同步时间?.date?.end
    )
      return false;
    const note =
      '按所示同步时点核对的阅读快照；不是实时监测。' +
      (timing === '待核实'
        ? ' 动态配置或现状在行动前需再查。原记录未明确事实核验日期，日期留空。'
        : factDate
          ? ''
          : ' 原记录未明确事实核验日期，日期留空。');
    if (
      literal(p.同步说明?.rich_text) !== note ||
      !same(header, {
        type: 'callout',
        rich_text: [span([nature, topic, timing].join(' · '))],
        icon: { type: 'emoji', emoji: '📖' },
        color: 'blue_background',
        children: [paragraph(note)],
      })
    )
      return false;

    const original = source.markdown.replace(/^# [^\r\n]*(?:\r?\n)+/u, '').replace(/[\r\n]+$/u, '');
    if (!same(parseMarkdown(original), copy.blocks.slice(1, -1))) return false;
    const mention = footer.children[1],
      time = footer.children[2];
    if (mention?.type !== 'paragraph' || time?.type !== 'paragraph') return false;
    const mentioned = mention.rich_text[0];
    if (
      mentioned?.type !== 'mention' ||
      mentioned.mention.type !== 'page' ||
      mentioned.mention.pageId !== id ||
      ![source.title, '原始保真记录'].includes(mentioned.text)
    )
      return false;
    const value = time.rich_text[0];
    const stamp =
      value?.type === 'text' &&
      /^同步核对时间：(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))。这是副本核对时间，不是事实发生日期。$/u.exec(
        value.text,
      )?.[1];
    if (!stamp) return false;
    const stamped = Date.parse(stamp),
      stored = Date.parse(p.同步时间?.date?.start);
    // Notion's date property can retain only the minute of the original footer timestamp.
    if (stored !== stamped && stored !== Math.floor(stamped / 60000) * 60000) return false;
    const sourceText = literal(canonical.properties?.Source?.rich_text);
    if (!sourceText) return false;
    const sourceMarkup = sourceText.replace(
      /(?<!`)[A-Za-z]:\\[^\s；，。`]+/gu,
      (s) => '`' + s + '`',
    );
    const codeLine = (label: string, v: string) => ({
      ...paragraph(label),
      rich_text: [span(label), { ...span(v), annotations: { code: true } }],
    });
    const children: AstBlock[] = [
      { ...paragraph(''), rich_text: parseInline('来源（原记录）：' + sourceMarkup) },
      {
        ...paragraph(''),
        rich_text: [
          { type: 'mention', mention: { type: 'page', pageId: id }, text: mentioned.text },
        ],
      },
      paragraph('同步核对时间：' + stamp + '。这是副本核对时间，不是事实发生日期。'),
      codeLine('源记录编号：', id),
      codeLine('源版本：', revision),
      codeLine('原 UTF-8 正文 SHA256：', digest),
      paragraph(
        '需要更正时，请告诉 Agent 修改哪条事实。直接编辑阅读副本不会自动改写长期记忆；源版本不同须重新同步，不能把旧副本当作最新。',
      ),
    ];
    return same(footer, { type: 'toggle', rich_text: [span('来源与同步核验')], children });
  } catch {
    return false;
  }
}
