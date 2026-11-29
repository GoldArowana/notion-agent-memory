// A local Notion HTTP fixture loaded only into the spawned stdio test process.
import { randomUUID } from 'node:crypto';

const dataSource = process.env.NOTION_DATA_SOURCE_ID;
const pageId = 'd999a645-e16a-4e52-86b6-b660715101d5';
let page;
const children = new Map();
const blocksById = new Map();

function list(results) {
  return { object: 'list', results, has_more: false, next_cursor: null };
}

function addBlocks(parentId, inputs, position, after) {
  const siblings = children.get(parentId) ?? [];
  const created = inputs.map((input) => {
    const block = {
      ...input,
      object: 'block',
      id: randomUUID(),
      has_children: false,
      last_edited_time: page.last_edited_time,
    };
    const nested = input[input.type]?.children ?? [];
    block[input.type] = { ...input[input.type] };
    delete block[input.type].children;
    blocksById.set(block.id, block);
    if (nested.length) addBlocks(block.id, nested);
    return block;
  });
  const anchor = after ?? position?.after_block?.id;
  let offset = siblings.length;
  if (position?.type === 'start') offset = 0;
  if (anchor) {
    const at = siblings.findIndex((b) => b.id === anchor);
    if (at < 0) throw Error('Invalid insertion anchor in HTTP fixture');
    offset = at + 1;
  }
  siblings.splice(offset, 0, ...created);
  children.set(parentId, siblings);
  if (blocksById.has(parentId)) blocksById.get(parentId).has_children = siblings.length > 0;
  return created;
}

globalThis.fetch = async (url, init) => {
  const { origin, pathname } = new URL(url);
  const path = pathname.slice('/v1/'.length);
  if (origin !== 'https://api.notion.com' || !pathname.startsWith('/v1/'))
    return new Response(null, { status: 403 });
  const body = init.body ? JSON.parse(init.body) : {};
  if (path === 'data_sources/' + dataSource) {
    return Response.json({
      object: 'data_source',
      id: dataSource,
      properties: { Name: { type: 'title', title: {} } },
    });
  }
  if (path === 'data_sources/' + dataSource + '/query' && init.method === 'POST') {
    return Response.json(list(page && !page.in_trash ? [page] : []));
  }
  if (path === 'pages' && init.method === 'POST') {
    if (page) return new Response(null, { status: 409 });
    page = {
      object: 'page',
      id: pageId,
      parent: body.parent,
      properties: body.properties,
      last_edited_time: '2026-01-01T00:00:00.000Z',
      in_trash: false,
      url: 'https://www.notion.so/' + pageId.replaceAll('-', ''),
    };
    addBlocks(pageId, body.children ?? []);
    return Response.json(page);
  }
  if (page && path === 'pages/' + pageId) {
    if (init.method === 'PATCH') {
      if (body.properties) Object.assign(page.properties, body.properties);
      if ('in_trash' in body) page.in_trash = body.in_trash;
      page.last_edited_time = '2026-01-02T00:00:00.000Z';
    }
    return Response.json(page);
  }
  const childPath = /^blocks\/([^/]+)\/children$/.exec(path);
  if (page && childPath && (childPath[1] === pageId || blocksById.has(childPath[1]))) {
    const id = childPath[1];
    const result =
      init.method === 'PATCH'
        ? addBlocks(id, body.children, body.position, body.after)
        : (children.get(id) ?? []);
    return Response.json(list(result));
  }
  const blockId = /^blocks\/([^/]+)$/.exec(path)?.[1];
  if (blockId && blocksById.has(blockId)) {
    const original = blocksById.get(blockId);
    if (init.method === 'PATCH' && body[original.type])
      Object.assign(original[original.type], body[original.type]);
    if (init.method === 'DELETE' || body.in_trash) {
      for (const siblings of children.values()) {
        const at = siblings.findIndex((b) => b.id === blockId);
        if (at !== -1) siblings.splice(at, 1);
      }
      blocksById.delete(blockId);
    }
    return Response.json(original);
  }
  return new Response(null, { status: 404 });
};
