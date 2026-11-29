import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { importLegacyPage } from '../dist/notion/legacy-import.js';

const para = (text) => ({ type: 'paragraph', rich_text: [{ type: 'text', text }], children: [] });
const record = (blocks) => ({
  status: 'ready',
  title: 'Same title',
  scope: 'team',
  tags: ['legacy-import', 'decision'],
  kind: 'fact',
  tier: 'semantic',
  markdown: 'original',
  format: 'native',
  blocks,
});
function fixture() {
  const destination = randomUUID(),
    pages = new Map(),
    rows = new Map(),
    calls = [];
  const state = { dropCreate: false, hidden: false, dropAppend: 0, failAppend: false };
  let tick = 0;
  function add(parent, raw, page) {
    const block = structuredClone(raw),
      id = randomUUID();
    const nested = block[block.type].children ?? [];
    delete block[block.type].children;
    const owner = parent === page ? 'page_id' : 'block_id';
    const out = {
      ...block,
      id,
      parent: { type: owner, [owner]: parent },
      has_children: nested.length > 0,
    };
    rows.get(parent).push(out);
    rows.set(id, []);
    for (const child of nested) add(id, child, page);
    pages.get(page).last_edited_time = String(++tick);
  }
  const schema = {
    properties: Object.fromEntries(
      Object.entries({
        Name: 'title',
        Source: 'url',
        Kind: 'select',
        Scope: 'rich_text',
        Tags: 'multi_select',
        Tier: 'select',
        Status: 'select',
      }).map(([k, type]) => [k, { type }]),
    ),
  };
  async function request(method, path, data) {
    calls.push({ method, path, data });
    if (method === 'GET' && path === 'data_sources/' + destination) return schema;
    if (path === 'data_sources/' + destination + '/query')
      return {
        object: 'list',
        has_more: false,
        results: state.hidden
          ? []
          : [...pages.values()].filter((p) => p.properties.Source.url === data.filter.url.equals),
      };
    if (method === 'POST' && path === 'pages') {
      const id = randomUUID();
      const p = {
        id,
        object: 'page',
        parent: data.parent,
        properties: structuredClone(data.properties),
        last_edited_time: String(++tick),
      };
      pages.set(id, p);
      rows.set(id, []);
      for (const block of data.children) add(id, block, id);
      if (state.dropCreate) throw new Error('lost create acknowledgment');
      return { id };
    }
    if (method === 'GET' && path.startsWith('pages/')) return pages.get(path.slice(6));
    const url = new URL(path, 'https://fixture.invalid/'),
      parent = url.pathname.split('/')[2];
    if (method === 'GET') {
      const offset = Number(url.searchParams.get('start_cursor') ?? 0),
        list = rows.get(parent),
        results = list.slice(offset, offset + 61);
      return {
        object: 'list',
        results: structuredClone(results),
        has_more: offset + 61 < list.length,
        next_cursor: offset + 61 < list.length ? String(offset + 61) : null,
      };
    }
    if (method === 'PATCH' && path.endsWith('/children')) {
      if (state.failAppend) throw new Error('request not observable');
      const page = [...pages.keys()].find((key) => key === parent) ?? [...pages.keys()].at(-1);
      for (const block of data.children) add(parent, block, page);
      for (const items of rows.values())
        for (const b of items) if (b.id === parent) b.has_children = true;
      if (state.dropAppend > 0 && --state.dropAppend === 0) throw new Error('lost append response');
      return {
        results: rows
          .get(parent)
          .slice(-data.children.length)
          .map((b) => ({ id: b.id })),
      };
    }
    throw new Error('Unexpected ' + method + ' ' + path);
  }
  return {
    run: (source, input) => importLegacyPage(request, destination, source, input),
    rows,
    pages,
    calls,
    state,
  };
}
test('legacy import publishes native rich blocks and verifies a replay by source ID, including nested content and tags', async () => {
  const f = fixture(),
    source = randomUUID();
  const note = record([
    {
      type: 'toggle',
      rich_text: [{ type: 'text', text: 'section' }],
      children: [para('真实的内容')],
    },
  ]);
  const imported = await f.run(source, note);
  assert.equal(imported.status, 'created');
  assert.equal(imported.lastEdited, f.pages.get(imported.pageId).last_edited_time);
  assert.deepEqual(await f.run(source, note), { ...imported, status: 'reused' });
  assert.equal(f.calls.filter((c) => c.path === 'pages').length, 1);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
  const second = await f.run(randomUUID(), note);
  assert.notEqual(second.pageId, imported.pageId);
  f.pages.get(imported.pageId).properties.Tags.multi_select = [];
  await assert.rejects(f.run(source, note), /metadata differs/);
});

test('large imports stop at an uncertain batch and resume without duplicating the verified prefix', async () => {
  const f = fixture(),
    source = randomUUID();
  const many = Array.from({ length: 105 }, (_, i) => para('line ' + i));
  const runs = Array.from({ length: 85 }, (_, i) => ({
    type: 'text',
    text: '[' + i + ']',
    annotations: { bold: i % 2 === 1 },
  }));
  const note = record([
    ...many,
    { type: 'paragraph', rich_text: runs, children: [] },
    {
      type: 'toggle',
      rich_text: [],
      children: [{ type: 'toggle', rich_text: [], children: [para('deep')] }],
    },
  ]);
  f.state.failAppend = true;
  await assert.rejects(f.run(source, note), /Append outcome is unconfirmed/);
  const [pageId] = f.pages.keys();
  assert.equal(f.rows.get(pageId).length, 0);
  f.state.failAppend = false;
  f.state.dropAppend = 1;
  await assert.rejects(f.run(source, note), /Append outcome is unconfirmed/);
  assert.equal(f.rows.get(pageId).length, 100);
  const resumed = await f.run(source, note);
  const rows = f.rows.get(pageId);
  assert.equal(resumed.pageId, pageId);
  assert.deepEqual(
    rows.slice(0, 105).map((b) => b.paragraph.rich_text[0].text.content),
    many.map((n) => n.rich_text[0].text),
  );
  assert.equal(
    rows
      .slice(105, -1)
      .flatMap((b) => b.paragraph.rich_text.map((t) => t.text.content))
      .join(''),
    runs.map((r) => r.text).join(''),
  );
  for (const c of f.calls.filter((c) => c.method === 'PATCH'))
    assert.ok(c.data.children.length <= 100);
  const count = f.calls.filter((c) => c.method === 'PATCH').length;
  assert.equal((await f.run(source, note)).status, 'reused');
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, count);
});

test('an uncertain create searches the permanent source marker and never sends a second create', async () => {
  const f = fixture(),
    source = randomUUID(),
    note = record([para('Source body')]);
  f.state.dropCreate = true;
  const recovered = await f.run(source, note);
  assert.equal(recovered.status, 'reused');
  f.state.hidden = true;
  await assert.rejects(f.run(randomUUID(), note), /Create outcome is unconfirmed/);
  assert.equal(f.calls.filter((c) => c.path === 'pages').length, 2);
});

test('divergent content, duplicate source markers and unsupported blocks never trigger destructive repair', async () => {
  const f = fixture(),
    source = randomUUID(),
    note = record([para('recoverable data')]);
  const { pageId } = await f.run(source, note);
  f.rows.get(pageId)[0].paragraph.rich_text[0].text.content = 'human edit';
  await assert.rejects(f.run(source, note), /content differs/);
  const alias = randomUUID();
  f.pages.set(alias, { ...f.pages.get(pageId), id: alias });
  await assert.rejects(f.run(source, note), /Multiple destination/);
  await assert.rejects(
    f.run(randomUUID(), record([{ type: 'readonly', original_type: 'child_page', children: [] }])),
    /readonly/i,
  );
  const rich_text = Array.from({ length: 101 }, (_, i) => ({
    type: 'text',
    text: 'Full text ' + i,
    annotations: { bold: i % 2 === 1 },
  }));
  await assert.rejects(
    f.run(randomUUID(), record([{ type: 'paragraph', rich_text, children: [] }])),
    /100 rich text runs/,
  );
  assert.equal(f.calls.filter((c) => c.path === 'pages').length, 1);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});
