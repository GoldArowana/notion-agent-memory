// A local Notion HTTP fixture loaded only into the spawned stdio test process.
import { randomUUID } from 'node:crypto';

const dataSource = process.env.NOTION_DATA_SOURCE_ID;
const pageId = 'd999a645-e16a-4e52-86b6-b660715101d5';
let page;
let children = [];

function list(results) {
  return { object: 'list', results, has_more: false, next_cursor: null };
}

function addBlocks(blocks) {
  children.push(
    ...blocks.map((block) => ({
      ...block,
      object: 'block',
      id: randomUUID(),
      has_children: false,
      last_edited_time: page.last_edited_time,
    })),
  );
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
    addBlocks(body.children);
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
  if (page && path === 'blocks/' + pageId + '/children') {
    if (init.method === 'PATCH') addBlocks(body.children);
    return Response.json(list(children));
  }
  return new Response(null, { status: 404 });
};
