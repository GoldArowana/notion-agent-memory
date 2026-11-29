import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderMarkdown,
  parseMarkdown,
  renderBlockFragment,
} from '../dist/notion/markdown-codec.js';
import { astFromBlocks, nativeBlock, nodeFromNative } from '../dist/notion/ast.js';

import { planReconciliation } from '../dist/notion/block-reconciler.js';

const id = '77dd8741-9b95-415b-b0c4-06e46158e8d5';
const t = (text, annotations) => ({ type: 'text', text, ...(annotations ? { annotations } : {}) });
const leaf = (type, text, extra = {}) => ({ type, children: [], rich_text: [t(text)], ...extra });

test('extended Markdown, native payloads and four-level structure round-trip through a single AST', () => {
  const long = '文'.repeat(1999) + '🍋' + '字'.repeat(2050);
  const md = [
    '# Storage',
    '',
    '- first',
    '  1. second',
    '    - [x] third',
    '      - fourth',
    '',
    '> [!NOTE] 💡',
    '> Annotated **bold** and $x+y$.',
    '',
    '<details><summary>More _detail_</summary>',
    '',
    '  | Signal | Value |',
    '  | --- | --- |',
    '  | signal | `latency` |',
    '',
    '</details>',
    '',
    '$$',
    'x = y + z',
    '$$',
    '',
    '```typescript',
    'let flag = true;',
    '```',
    ':caption Original _source_',
    '',
    long,
  ].join('\n');
  const tree = parseMarkdown(md);
  assert.equal(tree[1].children[0].children[0].children[0].rich_text[0].text, 'fourth');
  assert.equal(tree[2].rich_text.find((s) => s.type === 'equation').expression, 'x+y');
  assert.equal(tree[3].children[0].children[1].cells[1][0].annotations.code, true);
  assert.equal(tree[5].caption[1].annotations.italic, true);
  function wire(block) {
    const payload = nativeBlock(block);
    const decoded = nodeFromNative(undefined, payload.type, payload[payload.type]);
    return { ...decoded, children: block.children.map(wire) };
  }
  const restored = tree.map(wire);
  const rendered = renderMarkdown(restored);
  assert.deepEqual(parseMarkdown(rendered), tree);
  assert.equal(renderMarkdown(parseMarkdown(rendered)), rendered);
  const runs = nativeBlock(tree.at(-1)).paragraph.rich_text;
  assert.ok(runs.length >= 3);
  assert.ok(
    runs.every((r) => r.text.content.length <= 2000 && !/[\uD800-\uDBFF]$/.test(r.text.content)),
  );
});

test('all media directives preserve captions; hosted blocks use a stable ID regardless of signed URLs', () => {
  const assets = ['image', 'audio', 'video', 'pdf', 'file'].map((type) => ({
    type,
    id,
    asset_id: id,
    children: [],
    url: 'https://signed.invalid/file?secret=old',
    url_expires_at: '2026-01-01T00:00:00Z',
    hosting_type: 'notion_hosted',
    caption: [t('Live', { bold: true })],
    name: 'sample',
  }));
  const md = renderMarkdown(assets);
  assert.ok(!md.includes('signed.invalid'));
  assert.match(md, /notion:\/\/asset\//);
  for (const [i, block] of parseMarkdown(md).entries()) {
    assert.equal(block.type, assets[i].type);
    assert.equal(block.id, id);
    assert.equal(block.asset_id, id);
    assert.equal(block.hosting_type, 'notion_hosted');
    assert.deepEqual(block.caption, assets[i].caption);
    assert.equal(block.name, 'sample');
  }
  const refs = parseMarkdown(
    '!audio[Listen](https://example.org/sample.ogg)\n\n!embed[Source](https://example.org)\n\n!bookmark[Index](https://example.org/list)',
  );
  assert.deepEqual(parseMarkdown(renderMarkdown(refs)), refs);
});

test('read-only references, siblings and nested headings retain their boundaries', () => {
  const node = {
    type: 'readonly',
    original_type: 'column_list',
    id,
    children: [leaf('paragraph', 'preview')],
  };
  const heading = leaf('heading_2', 'Design', {
    color: 'green',
    is_toggleable: true,
    children: [leaf('quote', 'inside')],
  });
  assert.deepEqual(parseMarkdown(renderMarkdown([node, heading])), [node, heading]);
  assert.throws(() => parseMarkdown('<!-- notion:readonly-block type="video" id="bad" -->'));
  assert.throws(() => parseMarkdown('<details><summary>Unclosed</summary>\nplain'), /Unclosed/);
  assert.throws(() => parseMarkdown('```js\npartial'), /Unclosed/);
  assert.throws(() => parseMarkdown('$$\npartial'), /Unclosed/);
});

test('headerless tables, literal table pipes, fenced code and reserved paragraph starts survive rendering', () => {
  const table = {
    type: 'table',
    table_width: 2,
    has_column_header: false,
    has_row_header: true,
    children: [{ type: 'table_row', cells: [[t('a|b\\c')], [t(' spaces ')]], children: [] }],
  };
  const literal = leaf('paragraph', '# Literal heading\nnot a block boundary');
  const quote = leaf('quote', 'quoted\nline');
  const code = {
    type: 'code',
    rich_text: [t('```js\r\nlet total = 1;\r\n')],
    language: 'typescript',
    caption: [t('Listing')],
    children: [],
  };
  assert.deepEqual(parseMarkdown(renderMarkdown([table, literal, quote, code])), [
    table,
    literal,
    quote,
    code,
  ]);
  assert.equal(renderBlockFragment(table), '');
  assert.match(renderBlockFragment(table.children[0]), /^\|.*\|$/);
});

test('handwritten toggles and nested headings accept unindented bodies', () => {
  const tree = parseMarkdown(
    '<details>\n<summary>First</summary>\n<details><summary>Second</summary>\n# Heading\n</details>\n</details>',
  );
  assert.equal(tree[0].children[0].children[0].type, 'heading_1');
});

test('equation fences survive interior delimiters and original carriage returns', () => {
  for (const expression of ['$$', 'a\n$$\nb', '$$$\n$$\n$$$$', 'a\r\nb', '\\r\r\n$$']) {
    const value = [{ type: 'equation', expression, children: [] }];
    assert.deepEqual(parseMarkdown(renderMarkdown(value)), value);
  }
  const paragraphs = [
    leaf('paragraph', '<br>\n&amp; &#13; &lt;br&gt;'),
    leaf('paragraph', '<br>\n', { rich_text: [t('<br>\n', { code: true })] }),
  ];
  assert.deepEqual(parseMarkdown(renderMarkdown(paragraphs)), paragraphs);
});

test('a hosted callout icon is represented by identity without exposing download credentials', () => {
  const source = leaf('callout', 'Note', {
    id,
    icon: {
      type: 'file',
      file: { url: 'https://signed.invalid/download?token=old', expiry_time: '2026-12-01' },
    },
  });
  const body = renderMarkdown([source]);
  assert.ok(!body.includes('signed.invalid'));
  assert.ok(!body.includes('expiry_time'));
  const target = parseMarkdown(body);
  assert.equal(target[0].id, id);
  assert.deepEqual(target[0].icon, { type: 'file' });
  assert.throws(() => parseMarkdown(body.replace(id, 'invalid uuid')), /UUID/i);
  const plan = planReconciliation('1d4a362a-df4a-4b7c-bba6-1940666e6715', [source], target);
  assert.deepEqual(plan.mutations, []);
});

test('a native table with an opaque mention exports as a whole-table readonly reference', () => {
  const native = (block_id, parent_block_id, position, block_type, rich_metadata) => ({
    block_id,
    parent_block_id,
    position,
    block_type,
    rich_metadata,
  });
  const tree = astFromBlocks([
    native(id, null, 0, 'table', {
      table_width: 1,
      has_column_header: true,
      has_row_header: false,
    }),
    native('ebebc419-b923-488b-aaf4-e76dc7b851cc', id, 0, 'table_row', {
      cells: [[{ type: 'text', text: { content: 'Heading' } }]],
    }),
    native('2b52ee82-a58a-4403-a675-d6e16097c507', id, 1, 'table_row', {
      cells: [[{ type: 'mention', mention: { type: 'user', user: { id } }, plain_text: 'A user' }]],
    }),
  ]);
  assert.equal(tree[0].type, 'readonly');
  assert.equal(tree[0].children.length, 2);
  const body = renderMarkdown(tree);
  assert.equal(body, '<!-- notion:readonly-block type="table" id="' + id + '" -->');
  assert.deepEqual(
    planReconciliation('1d4a362a-df4a-4b7c-bba6-1940666e6715', tree, parseMarkdown(body)).mutations,
    [],
  );
});
