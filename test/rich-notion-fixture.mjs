import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

export function text(content) {
  return [{ type: 'text', text: { content, link: null }, plain_text: content, href: null }];
}

// Model Notion assigning IDs and returning only the siblings actually appended.
// Test HTTP requests never leave this fixture.
export function richPage(t) {
  const dataSourceId = randomUUID();
  const pageId = randomUUID();
  let clock = Date.parse('2026-01-12T00:00:00Z');
  const edited = () => new Date(++clock).toISOString();
  const page = {
    id: pageId,
    object: 'page',
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: { Name: { id: 'title', type: 'title', title: text('Engineering') } },
    last_edited_time: edited(),
  };
  const children = new Map([[pageId, []]]);
  const blocks = new Map();
  const writes = [];
  let failWrite = Infinity;
  function add(parentId, type, raw) {
    const payload = structuredClone(raw);
    const { children: nested = [], ...content } = payload;
    const id = randomUUID();
    const parentType = parentId === pageId ? 'page_id' : 'block_id';
    const block = {
      object: 'block',
      id,
      parent: { type: parentType, [parentType]: parentId },
      type,
      [type]: content,
      has_children: false,
      last_edited_time: edited(),
    };
    blocks.set(id, block);
    children.set(id, []);
    children.get(parentId).push(id);
    if (parentId !== pageId) blocks.get(parentId).has_children = true;
    for (const child of nested) add(id, child.type, child[child.type]);
    return id;
  }

  const list = (results, cursor = null) =>
    Response.json({
      object: 'list',
      results,
      has_more: cursor !== null,
      next_cursor: cursor,
    });
  const fetch = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname.slice('/v1/'.length);
    const [, id, subroute] = path.split('/');
    const body = init.body ? JSON.parse(init.body) : {};
    const method = init.method;
    if (path === 'data_sources/' + dataSourceId)
      return Response.json({
        object: 'data_source',
        id: dataSourceId,
        properties: { Name: { id: 'title', type: 'title' } },
      });
    if (method === 'GET' && path === 'pages/' + pageId) return Response.json(page);
    assert.ok(path.startsWith('blocks/') && children.has(id), 'unexpected ' + method + ' ' + path);
    if (method === 'GET' && subroute === 'children') {
      const offset = Number(parsed.searchParams.get('start_cursor') || 0);
      const ids = children.get(id);
      const size = Math.min(100, Number(parsed.searchParams.get('page_size') || 100));
      const next = offset + size;
      return list(
        ids.slice(offset, next).map((childId) => blocks.get(childId)),
        next < ids.length ? String(next) : null,
      );
    }
    if (method === 'GET') return Response.json(blocks.get(id));
    writes.push({ method, path, body });
    if (writes.length === failWrite) return new Response(null, { status: 400 });
    page.last_edited_time = edited();
    if (method === 'PATCH' && subroute === 'children') {
      assert.ok(
        body.children.length > 0 && body.children.length <= 100,
        'invalid append batch size',
      );
      const previous = children.get(id).slice();
      const index =
        body.position?.type === 'after_block'
          ? previous.indexOf(body.position.after_block.id) + 1
          : body.position?.type === 'start'
            ? 0
            : previous.length;
      if (body.position?.type === 'after_block')
        assert.ok(index > 0, 'after anchor must be a sibling');
      const ids = body.children.map((block) => {
        assert.equal(block.id, undefined);
        const nested = block[block.type].children ?? [];
        assert.ok(nested.length <= 100);
        assert.ok(
          nested.every((item) => !item[item.type].children?.length),
          'exceeds two-level append limit',
        );
        return add(id, block.type, block[block.type]);
      });
      children.set(id, [...previous.slice(0, index), ...ids, ...previous.slice(index)]);
      return list(ids.map((childId) => blocks.get(childId)));
    }
    if (method === 'PATCH') {
      const block = blocks.get(id);
      const changes = body[block.type];
      assert.ok(changes, 'patch must address the existing type');
      if (block[block.type].type === 'file')
        assert.deepEqual(
          Object.keys(changes),
          ['caption'],
          'hosted asset may receive caption-only patches',
        );
      block[block.type] = { ...block[block.type], ...changes };
      block.last_edited_time = edited();
      return Response.json(block);
    }
    throw new Error('unexpected mutation: ' + method + ' ' + path);
  };
  const dir = mkdtempSync(join(tmpdir(), 'rich-kb-'));
  const database = join(dir, 'cache.sqlite');
  let store;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    store?.close();
    store = new SqliteStore(database);
    const api = new NotionApiClient({
      token: 'fixture',
      dataSourceId,
      fetch,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      random: () => 0,
    });
    return new KnowledgeService(store, api, { dataSourceId, enableWrites: true });
  }
  return {
    pageId,
    database,
    add,
    children,
    blocks,
    writes,
    open,
    rejectWrite: (n) => {
      failWrite = n;
    },
  };
}
