import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSpans, readRichText, nativeRichText } from '../dist/notion/ast.js';
import { parseInline, renderInline } from '../dist/notion/inline-codec.js';

const page = '56b47fd4-de12-4966-81e3-09e975ea2366';
const text = (text, annotations, href) => ({
  type: 'text',
  text,
  ...(annotations && { annotations }),
  ...(href && { href }),
});
const roundtrip = (spans) => {
  const md = renderInline(spans);
  assert.deepEqual(parseInline(md), normalizeSpans(spans), md);
  assert.equal(renderInline(parseInline(md)), md);
  return md;
};

test('Markdown parses combined annotations, literal punctuation, formatted links and both mention kinds', () => {
  const spans = parseInline(
    '**bold _italic_** and ~~gone~~ <u>under</u> <span data-color="pink_background">pink</span> [`a**b`](https://example.org/a(b)) \\\\ \\*literal\\* $\\frac{1}{2}$ @[Design](notion://page/' +
      page +
      ')',
  );
  assert.deepEqual(spans, [
    text('bold ', { bold: true }),
    text('italic', { bold: true, italic: true }),
    text(' and '),
    text('gone', { strikethrough: true }),
    text(' '),
    text('under', { underline: true }),
    text(' '),
    text('pink', { color: 'pink_background' }),
    text(' '),
    text('a**b', { code: true }, 'https://example.org/a(b)'),
    text(' \\ *literal* '),
    { type: 'equation', expression: '\\frac{1}{2}' },
    text(' '),
    { type: 'mention', text: 'Design', mention: { type: 'page', pageId: page } },
  ]);
  assert.deepEqual(
    parseInline('@[Nov](notion://date/2026-11-29?end=2026-12-01&time_zone=Asia%2FShanghai)'),
    [
      {
        type: 'mention',
        text: 'Nov',
        mention: {
          type: 'date',
          start: '2026-11-29',
          end: '2026-12-01',
          time_zone: 'Asia/Shanghai',
        },
      },
    ],
  );
});

test('native rich spans, special labels, dates, literals and LaTeX survive Extended Markdown', () => {
  roundtrip([
    text('**Not markup** <br> # ['),
    text('A] £', { code: true, bold: true, italic: true }, 'https://example.org/a (b)?x=y\\z'),
    text('  `command`  ', { code: true }),
    text('   ', { underline: true }),
    {
      type: 'equation',
      expression: '\\frac{1}{2} + 100\\$ + $ + \\\\',
      annotations: { color: 'orange', code: true, bold: true },
    },
    {
      type: 'mention',
      text: '[[what]] $here$',
      mention: { type: 'page', pageId: page },
      annotations: { strikethrough: true, italic: true },
    },
    {
      type: 'mention',
      text: 'Nov 29 – Dec 1',
      mention: {
        type: 'date',
        start: '2026-11-29T10:00:00+08:00',
        end: '2026-12-01',
        time_zone: 'Asia/Shanghai',
      },
      annotations: { underline: true },
    },
    text('x', { bold: true }),
    text('y', { bold: true, italic: true }),
    text('z', { italic: true }),
    text('w', { bold: true }),
    text('`<u> @$ _~\\'),
  ]);
  assert.deepEqual(parseInline('***b+i***'), [text('b+i', { bold: true, italic: true })]);
});

test('long linked bold spans retain annotations across API UTF-16 chunks and reassemble canonically', () => {
  const input = [
    text('文'.repeat(1999) + '🐉' + 'x'.repeat(2500), { bold: true }, 'https://example.org/paper'),
  ];
  const raw = nativeRichText(input);
  assert.deepEqual(
    raw.map((r) => r.text.content.length),
    [1999, 2000, 502],
  );
  assert.ok(
    raw.every(
      (r) =>
        r.annotations.bold && r.text.link.url === input[0].href && r.text.content.isWellFormed(),
    ),
  );
  const result = readRichText(raw);
  assert.deepEqual(result, normalizeSpans(input));
  roundtrip(result);
});

test('unmatched markup stays literal; literal tags and bracket pairs in code cannot close a link', () => {
  assert.deepEqual(parseInline('loss *pending [unknown] `abc'), [
    text('loss *pending [unknown] `abc'),
  ]);
  roundtrip([text('<span data-color="red">x</span> <br> [a](b) ` \\ $$')]);
  roundtrip([text('] [ `a`', { code: true }, 'https://example.org/p')]);
  roundtrip([text(' \t ', { code: true })]);
});

test('identifiers inside styled prose keep literal underscores and intraword emphasis roundtrips', () => {
  assert.deepEqual(parseInline('**rename user_profile_name**'), [
    text('rename user_profile_name', { bold: true }),
  ]);
  roundtrip([text('hyper'), text('text', { italic: true }), text('ual')]);
  assert.deepEqual(parseInline('['.repeat(25_000)), [text('['.repeat(25_000))]);
});
