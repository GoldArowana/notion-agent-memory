import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { scanLegacy } from '../dist/notion/bootstrap-scan.js';
import { bootstrapFixture, rich } from './bootstrap-fresh-fixture.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const primary = {
  Name: 'title',
  Type: 'select',
  Scope: 'rich_text',
  Tags: 'multi_select',
  Source: 'rich_text',
  Status: 'select',
  SchemaVersion: 'number',
  OperationId: 'rich_text',
  OperationHash: 'rich_text',
  CreationOperationId: 'rich_text',
  CreationOperationHash: 'rich_text',
};
const reading = {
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
const schema = (types) =>
  Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { [type]: {} }]));
const owner = (type, id) => ({ type, [type]: id });
const par = (f, page, line) =>
  f.append(page.id, { type: 'paragraph', paragraph: { rich_text: rich(line) } });
function scanner(f) {
  const calls = [],
    warnings = [],
    markdown = new Map();
  const request = async (method, path) => {
    const [type, id, action] = path.split('?')[0].split('/');
    calls.push([method, type, id, action]);
    if (type === 'pages' && action === 'markdown') {
      assert.ok(path.endsWith('?markdown_version=v1'));
      if (!markdown.has(id)) throw new Error('Unavailable export');
      return structuredClone(markdown.get(id));
    }
    if (type === 'blocks' && action === 'children')
      return {
        object: 'list',
        results: structuredClone(f.childrenOf(id)),
        has_more: false,
        next_cursor: null,
      };
    if (type === 'data_sources' && action === 'query')
      return {
        object: 'list',
        results: structuredClone(
          [...f.pages.values()].filter((p) => p.parent.data_source_id === id),
        ),
        has_more: false,
        next_cursor: null,
      };
    const row = { pages: f.pages, databases: f.databases, data_sources: f.sources }[type]?.get(id);
    if (!row) throw new Error('not found');
    return structuredClone(row);
  };
  return {
    calls,
    warnings,
    markdown,
    run: (skip = [], inventory = false) =>
      scanLegacy(
        request,
        f.root.id,
        f.childrenOf(f.root.id),
        new Set(skip),
        (m) => warnings.push(m),
        inventory,
      ),
  };
}

test('legacy scan checks ownership, visits nested pages, skips V2 and retains unknown or unreadable collections', async (t) => {
  const f = await bootstrapFixture(t),
    c = f.database(f.root.id, 'Legacy', schema(primary)),
    business = f.database(f.root.id, 'Business');
  const v2 = f.database(f.root.id, 'V2');
  const businessNote = f.page(owner('data_source_id', business.source.id), 'Business note');
  par(f, businessNote, 'Retain the original and copy the native note');
  const item = f.page(owner('data_source_id', c.source.id), 'Fixture A');
  const a = par(f, item, 'Important fixture');
  const section = f.page(owner('page_id', f.root.id), 'Section'),
    nested = f.page(owner('page_id', section.id), 'Nested');
  par(f, nested, 'Nested fixture');
  const foreign = f.database(f.outside.id, 'Elsewhere');
  f.childrenOf(section.id).push({
    ...f.childrenOf(f.outside.id)[0],
    parent: owner('page_id', section.id),
  });
  const s = scanner(f);
  const groups = (await s.run([v2.db.id])).groups,
    group = (id) => groups.find((g) => g.id === id);
  assert.ok(group(c.db.id).archive && group(c.db.id).complete);
  assert.equal(group(c.db.id).notes[0].id, item.id);
  assert.ok(!group(business.db.id).archive);
  assert.ok(group(business.db.id).notes.some((n) => n.id === businessNote.id));
  assert.ok(!group(section.id).archive && !group(section.id).complete);
  assert.ok(group(section.id).notes.some((n) => n.id === nested.id));
  assert.ok(!group(v2.db.id));
  assert.ok(!s.calls.some(([, , id]) => id === foreign.source.id || id === v2.db.id));
  const expected = group(c.db.id).fingerprint;
  const ambiguous = f.append(f.root.id, {
    type: 'toggle',
    toggle: { rich_text: rich('Unverified toggle') },
  });
  ambiguous.has_children = true;
  ambiguous.parent = owner('page_id', f.outside.id);
  const partial = await s.run([v2.db.id]);
  assert.equal(partial.incompleteBranches, 1);
  assert.ok(partial.groups.some((g) => g.id === c.db.id && g.complete));
  assert.equal(
    (await s.run([v2.db.id], true)).groups.find((g) => g.id === c.db.id).fingerprint,
    expected,
  );
  a.paragraph.rich_text = rich('Edited within the same Notion minute');
  assert.notEqual(
    (await s.run([v2.db.id], true)).groups.find((g) => g.id === c.db.id).fingerprint,
    expected,
  );
  a.paragraph.rich_text = rich('Important fixture');
  f.page(owner('data_source_id', c.source.id), 'New concurrent page');
  assert.notEqual(
    (await s.run([v2.db.id], true)).groups.find((g) => g.id === c.db.id).fingerprint,
    expected,
  );
});

test('only the intact reading directory and its locally owned inline view qualify for archival', async (t) => {
  const f = await bootstrapFixture(t),
    r = f.database(f.root.id, 'Reading', schema(reading));
  const folder = f.page(owner('page_id', f.root.id), 'Synthetic folder');
  const intro = par(f, folder, '从下面的列表选择一条记忆，直接阅读正文。');
  par(
    f,
    folder,
    '先看“性质”和“时效”：事实来自已保存记录，推断需要另行验证；事实快照不是实时状态。事实日期没有明确来源时留空，不能用同步时间代替。',
  );
  const linked = f.database(folder.id, 'Filtered reading view');
  linked.db.is_inline = true;
  linked.db.data_sources = r.db.data_sources;
  const s = scanner(f),
    read = async () => (await s.run()).groups.find((g) => g.id === folder.id);
  assert.equal((await read()).archive, true);
  intro.paragraph.rich_text[0].text.link = { url: 'https://example.org/my-annotation' };
  assert.equal((await read()).archive, false);
  assert.equal(
    s.calls.filter(([, , id, method]) => id === r.source.id && method === 'query').length,
    2,
  );
});

test('reading projection deduplication depends on a readable original and actual current content', async (t) => {
  const f = await bootstrapFixture(t),
    c = f.database(f.root.id, 'Legacy', schema(primary)),
    r = f.database(f.root.id, 'Reading', schema(reading));
  const original = f.page(owner('data_source_id', c.source.id), 'Bench notes');
  const body = 'Verified fixture body';
  par(f, original, body);
  const p = {};
  for (const [name, value] of Object.entries({
    原始ID: original.id,
    原始版本: hash('edition'),
    正文校验: hash(body),
  }))
    p[name] = { type: 'rich_text', rich_text: rich(value) };
  p.原始记录 = { type: 'url', url: 'https://www.notion.so/' + original.id.replaceAll('-', '') };
  const copy = f.page(owner('data_source_id', r.source.id), 'Bench notes', { properties: p });
  const paragraph = par(f, copy, body);
  const s = scanner(f),
    scan = async (inventory = false) =>
      (await s.run([], inventory)).groups.find((g) => g.id === r.db.id);
  const g = await scan();
  assert.ok(g.archive && g.complete);
  assert.equal(g.notes.length, 0);
  assert.equal((await scan(true)).fingerprint, g.fingerprint);
  assert.ok(!s.calls.some(([, , , action]) => action === 'markdown'));
  original.properties.SchemaVersion = { type: 'number', number: 1 };
  const legacyMarkdown = body + '\n';
  copy.properties.正文校验.rich_text = rich(hash(legacyMarkdown));
  const exportValue = {
    id: original.id,
    markdown: legacyMarkdown,
    truncated: false,
    unknown_block_ids: [],
  };
  const copiedOnUncertainty = async () => {
    const group = await scan();
    assert.ok(
      group.archive &&
        group.notes.some((n) => n.id === copy.id && n.record.tags.includes('legacy-reading')),
    );
  };
  await copiedOnUncertainty();
  s.markdown.set(original.id, { ...exportValue, truncated: true });
  await copiedOnUncertainty();
  s.markdown.set(original.id, { ...exportValue, warnings: ['fixture'] });
  await copiedOnUncertainty();
  s.markdown.set(original.id, exportValue);
  const full = await s.run();
  assert.equal(full.groups.find((gr) => gr.id === c.db.id).notes[0].record.markdown, body);
  const verified = full.groups.find((gr) => gr.id === r.db.id);
  assert.ok(verified.archive && verified.notes.length === 0);
  assert.equal((await scan(true)).fingerprint, verified.fingerprint);
  paragraph.paragraph.rich_text = rich(body + ' — human edit');
  const historical = await scan();
  assert.ok(historical.archive && historical.notes[0].record.tags.includes('legacy-reading'));
  const updated = await scan(true);
  assert.equal(updated.fingerprint, historical.fingerprint);
  assert.notEqual(updated.fingerprint, g.fingerprint);
  f.pages.delete(original.id);
  assert.ok((await scan()).notes.some((n) => n.id === copy.id));
});

test('CLI saves a human-edited reading footer as an independent native edition before retiring the source', async (t) => {
  const f = await bootstrapFixture(t),
    old = f.database(f.root.id, 'Legacy', schema(primary)),
    readingDb = f.database(f.root.id, 'Reading', schema(reading));
  const body = 'Identical bench measurements.',
    comment = 'Human addition: keep the raw data for recalibration.';
  const original = f.page(owner('data_source_id', old.source.id), 'Test bench');
  par(f, original, body);
  const values = Object.fromEntries(
    Object.entries({
      原始ID: original.id,
      原始版本: hash('fixture revision'),
      正文校验: hash(body),
    }).map(([key, value]) => [key, { type: 'rich_text', rich_text: rich(value) }]),
  );
  const readingPage = f.page(owner('data_source_id', readingDb.source.id), 'Test bench', {
    properties: { ...values, 原始记录: { type: 'url', url: original.url } },
  });
  par(f, readingPage, body);
  f.append(readingPage.id, {
    type: 'toggle',
    toggle: {
      rich_text: rich('来源与同步核验'),
      children: [{ type: 'paragraph', paragraph: { rich_text: rich(comment) } }],
    },
  });
  const applied = await f.run(['--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.ok(readingDb.db.in_trash, applied.stdout + '\n' + applied.stderr);
  const rescued = [...f.pages.values()].filter((p) =>
    p.properties.Tags?.multi_select?.some((t) => t.name === 'legacy-reading'),
  );
  assert.equal(rescued.length, 1);
  const blocks = f.childrenOf(rescued[0].id);
  assert.ok(blocks[0].paragraph.rich_text.some((s) => s.text.content === body));
  const footer = blocks.find((b) => b.type === 'toggle');
  assert.equal(footer.toggle.rich_text[0].text.content, '来源与同步核验');
  assert.ok(
    f.childrenOf(footer.id).some((b) => b.paragraph?.rich_text[0].text.content === comment),
  );
});
