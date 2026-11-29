import test from 'node:test';
import assert from 'node:assert/strict';
import { planReconciliation, applyReconciliation } from '../dist/notion/block-reconciler.js';
import { DefinitiveWriteError, UncertainWriteError } from '../dist/domain/types.js';

const id = (n) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const root = id(0);
const text = (text) => [{ type: 'text', text }];
const p = (value, n) => ({
  type: 'paragraph',
  rich_text: text(value),
  children: [],
  ...(n !== undefined ? { id: id(n) } : {}),
});
const asset = (n, type = 'video') => ({
  type,
  id: id(n),
  asset_id: id(n),
  hosting_type: 'notion_hosted',
  url: 'https://files.example/signed?token=old',
  caption: text('original caption'),
  children: [],
});
const marker = (node) => ({ ...node, url: '', children: [] });
const unknown = (n, children = []) => ({
  type: 'readonly',
  id: id(n),
  original_type: 'column_list',
  raw: {},
  children,
});
const table = (columns, heading, rows, n) => ({
  type: 'table',
  table_width: columns,
  has_column_header: heading,
  has_row_header: false,
  children: rows,
  ...(n === undefined ? {} : { id: id(n) }),
});
const row = (cells, n) => ({
  type: 'table_row',
  cells: cells.map(text),
  children: [],
  ...(n === undefined ? {} : { id: id(n) }),
});
function recorder() {
  const calls = [];
  return {
    calls,
    patchBlock: async (id, body) => {
      calls.push(['patch', id, body]);
    },
    appendBlocks: async (parent, nodes, position) => {
      calls.push(['insert', parent, nodes, position]);
      return [];
    },
    archiveBlock: async (id) => {
      calls.push(['archive', id]);
    },
  };
}

test('one edited paragraph makes one PATCH among twenty blocks and retains hosted image and video IDs', async () => {
  const source = Array.from({ length: 20 }, (_, i) => p('observation ' + i, i + 1));
  source[4] = asset(5, 'image');
  source[14] = asset(15);
  const target = source.map((node, i) =>
    node.type === 'paragraph' ? p('observation ' + i) : marker(node),
  );
  const noChange = planReconciliation(root, source, target);
  assert.equal(noChange.stats.blocksUnchanged, 20);
  assert.deepEqual(noChange.mutations, []);
  target[9] = p('corrected observation');
  const writer = recorder();
  const stats = await applyReconciliation(planReconciliation(root, source, target), writer);
  assert.deepEqual(stats, {
    blocksUnchanged: 19,
    blocksUpdated: 1,
    blocksInserted: 0,
    blocksDeleted: 0,
  });
  assert.equal(writer.calls.length, 1);
  const [[operation, block, body]] = writer.calls;
  assert.equal(operation, 'patch');
  assert.equal(block, id(10));
  assert.equal(body.paragraph.rich_text[0].text.content, 'corrected observation');
  assert.deepEqual(Object.keys(body.paragraph), ['rich_text']);
});

test('protected references bind ancestors and hosted caption patches carry no signed URL', async () => {
  const media = asset(2);
  const src = [{ ...p('section', 1), children: [media] }, p('end', 3)];
  const target = [
    p('new sibling'),
    { ...p('renamed'), children: [{ ...marker(media), caption: text('new caption') }] },
    p('end'),
  ];
  const plan = planReconciliation(root, src, target),
    writer = recorder();
  const stats = await applyReconciliation(plan, writer);
  assert.deepEqual(stats, {
    blocksUnchanged: 1,
    blocksUpdated: 2,
    blocksInserted: 1,
    blocksDeleted: 0,
  });
  assert.equal(writer.calls[0][3], 'start');
  assert.deepEqual(
    writer.calls.slice(1).map((m) => m[1]),
    [id(1), id(2)],
  );
  assert.deepEqual(Object.keys(writer.calls[2][2].video), ['caption']);
  assert.equal(JSON.stringify(writer.calls).includes('token=old'), false);
});

test('omission, invalid moves, and foreign or duplicate block markers fail during planning', () => {
  const a = asset(11),
    b = unknown(12, [p('inside', 14)]);
  const old = [p('original', 10), { ...p('container', 13), children: [a, b] }];
  for (const target of [
    [p('changed'), p('different')],
    [p('changed'), marker(a), b],
    [{ ...p('container'), children: [b, marker(a)] }],
    [{ ...p('container'), children: [marker(a), marker(a), b] }],
    [{ ...p('container'), children: [marker(a), marker(asset(91)), b] }],
    [
      {
        ...p('container'),
        children: [marker(a), { ...b, children: [p('changed protected text')] }],
      },
    ],
    [{ ...p('container'), children: [{ ...marker(a), type: 'image' }, b] }],
  ])
    assert.throws(() => planReconciliation(root, old, target), DefinitiveWriteError);
  const preserved = planReconciliation(root, old, [
    p('original'),
    { ...p('container'), children: [marker(a), { ...b, children: [], raw: undefined }] },
  ]);
  assert.equal(preserved.stats.blocksUnchanged, 5);
  assert.deepEqual(preserved.mutations, []);
});

test('duplicate paragraphs, middle insertions, deletions and type changes retain surviving anchors', async () => {
  const src = ['repeat', 'obsolete', 'repeat', 'last'].map((word, i) => p(word, i + 1));
  const target = [p('top'), p('repeat'), { type: 'divider', children: [] }, p('repeat'), p('last')];
  const writer = recorder();
  const stats = await applyReconciliation(planReconciliation(root, src, target), writer);
  assert.deepEqual(stats, {
    blocksUnchanged: 3,
    blocksUpdated: 0,
    blocksInserted: 2,
    blocksDeleted: 1,
  });
  assert.deepEqual(
    writer.calls.map((m) => m[0]),
    ['insert', 'insert', 'archive'],
  );
  assert.equal(writer.calls[0][3], 'start');
  assert.deepEqual(writer.calls[1][3], { after: id(1) });
  assert.equal(writer.calls[2][1], id(2));
});

test('table cells patch in place; a different width requires replacing the table subtree', async () => {
  const src = table(2, true, [row(['A', 'B'], 21), row(['C', 'D'], 22)], 20);
  const newTable = table(2, false, [row(['A', 'B']), row(['changed', 'D'])]);
  const plan = planReconciliation(root, [src], [newTable]),
    writer = recorder();
  await applyReconciliation(plan, writer);
  assert.deepEqual(
    writer.calls.map((m) => [m[0], m[1]]),
    [
      ['patch', id(20)],
      ['patch', id(22)],
    ],
  );
  assert.deepEqual(writer.calls[0][2], { table: { has_column_header: false } });
  const wide = table(3, true, [row(['A', 'B', 'C'])]);
  assert.deepEqual(planReconciliation(root, [src], [wide]).stats, {
    blocksUnchanged: 0,
    blocksUpdated: 0,
    blocksInserted: 2,
    blocksDeleted: 3,
  });
  assert.throws(() => planReconciliation(root, [src], [{ ...wide, id: src.id }]), /width|type/i);
  assert.throws(
    () => planReconciliation(root, [src], [table(2, true, [row(['short'])])]),
    /width/i,
  );
});

test('a native rejection after a successful patch leaves an uncertain write', async () => {
  const plan = planReconciliation(root, [p('one', 1), p('two', 2)], [p('ONE'), p('TWO')]);
  let calls = 0;
  const writer = recorder();
  writer.patchBlock = async () => {
    if (++calls === 2) throw new DefinitiveWriteError('invalid second patch');
  };
  await assert.rejects(applyReconciliation(plan, writer), UncertainWriteError);
  assert.equal(calls, 2);
});

test('callout icons and external file metadata are never silently dropped or resubmitted', () => {
  const callout = (icon, rich_text = text('title')) => ({
    type: 'callout',
    id: id(22),
    children: [],
    rich_text,
    ...(icon ? { icon } : {}),
  });
  const remote = callout({ type: 'file', file: { url: 'https://example.org/icon?signature=old' } });
  const [patch] = planReconciliation(
    root,
    [remote],
    [callout({ type: 'file' }, text('new title'))],
  ).mutations;
  assert.deepEqual(Object.keys(patch.payload.callout), ['rich_text']);
  for (const desired of [[], [callout(undefined)], [callout({ type: 'emoji', emoji: 'X' })]]) {
    assert.throws(() => planReconciliation(root, [remote], desired), DefinitiveWriteError);
  }
  const emoji = callout({ type: 'emoji', emoji: 'A' });
  assert.throws(
    () => planReconciliation(root, [emoji], [callout(undefined)]),
    /cannot clear a callout icon/i,
  );
  const [iconPatch] = planReconciliation(
    root,
    [emoji],
    [callout({ type: 'emoji', emoji: 'B' })],
  ).mutations;
  assert.deepEqual(iconPatch.payload.callout, { icon: { type: 'emoji', emoji: 'B' } });
  const f = {
    type: 'file',
    id: id(30),
    hosting_type: 'external',
    url: 'https://example.org/a',
    caption: [],
    name: 'one',
    children: [],
  };
  const { name: _name, ...unnamed } = f;
  const [filePatch] = planReconciliation(
    root,
    [f],
    [{ ...unnamed, url: 'https://example.org/b' }],
  ).mutations;
  assert.deepEqual(filePatch.payload.file, {
    external: { url: 'https://example.org/b' },
    name: '',
  });
});
