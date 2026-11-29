import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { matchesGeneratedCopy } from '../dist/notion/bootstrap-reading-copy.js';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const span = (content, fields = {}) => ({ type: 'text', text: { content }, ...fields });
const prop = (text) => ({ type: 'rich_text', rich_text: [span(text)] });
const para = (...rich_text) => ({
  type: 'paragraph',
  paragraph: { rich_text },
  has_children: false,
});

function fixture() {
  const id = randomUUID(),
    title = 'Motor bench',
    when = '2026-01-10T02:00:26.123Z';
  const properties = { Source: prop('Synthetic lab log') };
  const canonical = { id, last_edited_time: when, properties };
  const markdown =
    '# Motor bench\n\n[Bench reference](https://example.invalid/lab) and **evidence**.';
  const revision = digest(
    JSON.stringify({ markdown, properties, updatedAt: when }, (_k, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
        : v,
    ),
  );
  const note = '按所示同步时点核对的阅读快照；不是实时监测。 原记录未明确事实核验日期，日期留空。';
  const hash = digest(markdown),
    url = 'https://www.notion.so/' + id.replaceAll('-', '');
  const projection = {
    properties: {
      标题: { type: 'title', title: [span(title)] },
      原始ID: prop(id),
      原始版本: prop(revision),
      原始记录: { url },
      正文校验: prop(hash),
      同步说明: prop(note),
      同步时间: { date: { start: '2026-01-10T02:00:00.000Z' } },
      性质: { select: { name: '事实' } },
      主题: { select: { name: 'Test bench' } },
      时效: { select: { name: '背景资料' } },
      事实日期: { date: null },
    },
  };
  const codeLine = (name, value) => para(span(name), span(value, { annotations: { code: true } }));
  const blocks = [
    {
      type: 'callout',
      callout: {
        color: 'blue_background',
        icon: { type: 'emoji', emoji: '📖' },
        rich_text: [span('事实 · Test bench · 背景资料')],
      },
      has_children: true,
      children: [para(span(note))],
    },
    para(
      {
        type: 'text',
        text: { content: 'Bench reference', link: { url: 'https://example.invalid/lab' } },
      },
      span(' and '),
      span('evidence', { annotations: { bold: true } }),
      span('.'),
    ),
    {
      type: 'toggle',
      toggle: { rich_text: [span('来源与同步核验')] },
      has_children: true,
      children: [
        para(span('来源（原记录）：Synthetic lab log')),
        para({
          type: 'mention',
          mention: { type: 'page', page: { id } },
          plain_text: title,
          href: url,
        }),
        para(span('同步核对时间：' + when + '。这是副本核对时间，不是事实发生日期。')),
        codeLine('源记录编号：', id),
        codeLine('源版本：', revision),
        codeLine('原 UTF-8 正文 SHA256：', hash),
        para(
          span(
            '需要更正时，请告诉 Agent 修改哪条事实。直接编辑阅读副本不会自动改写长期记忆；源版本不同须重新同步，不能把旧副本当作最新。',
          ),
        ),
      ],
    },
  ];
  return [projection, blocks, canonical, { title, kind: 'fact', markdown }];
}

test('recognizes the generated projection only with exact source, rich body and intact wrappers', () => {
  assert.equal(matchesGeneratedCopy(...fixture()), true);
  for (const change of [
    ([, blocks]) =>
      (blocks[1].paragraph.rich_text[0].text.link.url = 'https://example.invalid/edited'),
    ([, blocks]) => (blocks[1].paragraph.rich_text[2].annotations.bold = false),
    ([, blocks]) => blocks[0].children.push(para(span('New finding'))),
    ([, blocks]) => blocks.at(-1).children[0].paragraph.rich_text.push(span('Added provenance')),
    ([, blocks]) =>
      (blocks.at(-1).children[1].paragraph.rich_text[0].mention.page.id = randomUUID()),
    ([, blocks]) => (blocks.at(-1).children[3].paragraph.rich_text[1].annotations.code = false),
    ([row]) => (row.properties.标题.title = [span('Revised title')]),
    ([row]) => (row.properties.同步时间.date.start = '2026-01-10T02:01:00Z'),
    ([row]) => (row.properties.同步时间.date.start = '2026-01-10T02:00:20Z'),
    ([, , page]) => (page.last_edited_time = '2026-02-10T02:00:00.000Z'),
    ([, , , note]) => (note.markdown += '\nAdditional source evidence'),
  ]) {
    const data = fixture();
    change(data);
    assert.equal(matchesGeneratedCopy(...data), false);
  }
});
