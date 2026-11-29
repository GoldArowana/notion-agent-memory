import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  astFromBlocks,
  nativeBlock,
  nativePayload,
  nativeRichText,
  nodeFromNative,
  normalizeSpans,
  plainSpans,
  readRichText,
} from '../dist/notion/ast.js';

test('native rich text roundtrips marked links, equations and page/date mentions', () => {
  const id = randomUUID();
  const spans = [
    {
      type: 'text',
      text: '文稿',
      href: 'https://example.org/a?b=c',
      annotations: {
        bold: true,
        italic: true,
        strikethrough: true,
        underline: true,
        code: true,
        color: 'blue_background',
      },
    },
    { type: 'equation', expression: 'x^2', annotations: { color: 'orange' } },
    { type: 'mention', mention: { type: 'page', pageId: id }, text: 'Research' },
    {
      type: 'mention',
      mention: {
        type: 'date',
        start: '2026-02-03T10:00:00',
        end: '2026-02-04T10:00:00',
        time_zone: 'Asia/Shanghai',
      },
      text: 'Feb 3–4',
    },
  ];
  const native = nativeRichText(spans);
  assert.deepEqual(native[0].annotations, spans[0].annotations);
  assert.deepEqual(native[2], { type: 'mention', mention: { type: 'page', page: { id } } });
  assert.deepEqual(native[3].mention.date, {
    start: '2026-02-03T10:00:00',
    end: '2026-02-04T10:00:00',
    time_zone: 'Asia/Shanghai',
  });
  const read = native.map((raw, index) => ({ ...raw, plain_text: spans[index].text ?? 'formula' }));
  assert.deepEqual(readRichText(read), spans);
  assert.equal(plainSpans(spans), '文稿x^2ResearchFeb 3–4');
});

test('2000 UTF-16 units per text run without splitting a surrogate pair or changing links/marks', () => {
  const text = 'x'.repeat(1999) + '📐' + 'y'.repeat(1999) + '🪶';
  const spans = [
    {
      type: 'text',
      text,
      href: 'https://example.org/p',
      annotations: { bold: true, underline: true },
    },
  ];
  const result = nativeRichText(spans);
  assert.deepEqual(
    result.map((x) => x.text.content.length),
    [1999, 2000, 3],
  );
  for (const part of result) {
    assert.ok(part.text.content.isWellFormed());
    assert.deepEqual(part.text.link, { url: spans[0].href });
    assert.deepEqual(part.annotations, spans[0].annotations);
  }
  assert.deepEqual(readRichText(result), spans);
  assert.equal(nativeRichText([{ type: 'text', text: 'a'.repeat(200_000) }]).length, 100);
  assert.throws(() => nativeRichText([{ type: 'text', text: 'a'.repeat(200_001) }]), /100/);
  assert.throws(() => nativeRichText([{ type: 'equation', expression: 'x'.repeat(1001) }]), /1000/);
  assert.deepEqual(
    normalizeSpans([
      { type: 'text', text: 'a', annotations: { bold: false, color: 'default' } },
      { type: 'text', text: 'b' },
    ]),
    [{ type: 'text', text: 'ab' }],
  );
});

test('unknown native spans and block types keep a readonly node and its original data', () => {
  const id = randomUUID();
  const future = {
    rich_text: [{ type: 'mention', mention: { type: 'user', user: { id } }, plain_text: 'Author' }],
  };
  for (const [type, raw] of [
    ['paragraph', future],
    ['column_list', { future: 'metadata' }],
  ]) {
    const node = nodeFromNative(id, type, raw);
    assert.deepEqual(node, { id, type: 'readonly', original_type: type, raw, children: [] });
    assert.throws(() => nativeBlock(node), /readonly/);
  }
});

test('hosted media identity, fresh link and expiry survive reads, only captions are writable', () => {
  for (const type of ['image', 'audio', 'video', 'pdf', 'file']) {
    const id = randomUUID();
    const input = {
      type: 'file',
      file: { url: 'https://files.example/123?signature=abc', expiry_time: '2026-12-29T19:12:00Z' },
      caption: [{ type: 'text', text: { content: 'Fig 3' } }],
      name: 'raw.png',
    };
    const node = nodeFromNative(id, type, input);
    assert.equal(node.id, id);
    assert.equal(node.asset_id, id);
    assert.equal(node.url, input.file.url);
    assert.equal(node.url_expires_at, input.file.expiry_time);
    assert.deepEqual(nativePayload(node, 'update'), { caption: input.caption });
    assert.throws(() => nativeBlock(node), /hosted/);
  }
  const callout = nodeFromNative(randomUUID(), 'callout', {
    icon: { type: 'file', file: { url: 'https://example.org/signed' } },
    rich_text: [],
  });
  assert.throws(() => nativeBlock(callout), /hosted/);
  assert.equal('icon' in nativePayload(callout, 'update'), false);
});

test('flat native rows rebuild a tree by parent and sibling position independently of input order', () => {
  const [top, first, second] = [randomUUID(), randomUUID(), randomUUID()];
  const row = (block_id, parent_block_id, position, block_type, rich_metadata) => ({
    block_id,
    parent_block_id,
    position,
    block_type,
    rich_metadata,
  });
  const [root] = astFromBlocks([
    row(second, top, 1, 'table_row', { cells: [[{ type: 'text', text: { content: 'A' } }]] }),
    row(top, null, 0, 'column_list', { width: 'legacy' }),
    row(first, top, 0, 'heading_2', { rich_text: [], is_toggleable: true, color: 'red' }),
  ]);
  assert.equal(root.type, 'readonly');
  assert.deepEqual(
    root.children.map((x) => x.id),
    [first, second],
  );
  assert.deepEqual(nativePayload(root.children[0], 'update'), {
    rich_text: [],
    is_toggleable: true,
    color: 'red',
  });
  assert.deepEqual(nativeBlock(root.children[1]).table_row.cells, [
    [{ type: 'text', text: { content: 'A' } }],
  ]);
  assert.throws(() => astFromBlocks([row(first, top, 0, 'quote', {})]), /parent/);
});

test('unsupported table row content protects the table and keeps accessible rows', () => {
  const [id, known, unknown] = [randomUUID(), randomUUID(), randomUUID()];
  const [table] = astFromBlocks([
    {
      block_id: id,
      parent_block_id: null,
      position: 0,
      block_type: 'table',
      rich_metadata: { table_width: 1 },
    },
    {
      block_id: known,
      parent_block_id: id,
      position: 0,
      block_type: 'table_row',
      rich_metadata: { cells: [[{ type: 'text', text: { content: 'visible' } }]] },
    },
    {
      block_id: unknown,
      parent_block_id: id,
      position: 1,
      block_type: 'table_row',
      rich_metadata: {
        cells: [
          [{ type: 'mention', mention: { type: 'user', user: { id } }, plain_text: 'Owner' }],
        ],
      },
    },
  ]);
  assert.equal(table.original_type, 'table');
  assert.equal(table.id, id);
  assert.equal(table.children[0].cells[0][0].text, 'visible');
  assert.equal(table.children[1].original_type, 'table_row');
  assert.throws(() => nativeBlock(table), /readonly/);
  assert.throws(
    () =>
      astFromBlocks([
        { block_id: id, parent_block_id: id, block_type: 'quote', position: 0, rich_metadata: {} },
      ]),
    /cycle/i,
  );
});

test('custom callout icons emit only their writable identity, future rich annotations stay protected', () => {
  const id = randomUUID();
  const icon = {
    type: 'custom_emoji',
    custom_emoji: { id, name: 'team', url: 'https://example.org/response-only' },
  };
  const node = nodeFromNative(id, 'callout', { icon, rich_text: [] });
  assert.deepEqual(nativePayload(node, 'update').icon, {
    type: 'custom_emoji',
    custom_emoji: { id },
  });
  const decorated = {
    type: 'text',
    text: { content: 'future' },
    annotations: { future_decoration: true },
  };
  assert.equal(nodeFromNative(id, 'quote', { rich_text: [decorated] }).type, 'readonly');
});
