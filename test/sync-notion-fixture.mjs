import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

export const epoch = '2026-10-14T10:30:00.000Z';
export const instant = (offset) => new Date(Date.parse(epoch) + offset).toISOString();
export const rich = (content) => [
  { type: 'text', text: { content, link: null }, plain_text: content },
];

export function workspace(t, { extras = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'notion-sync-e2e-'));
  const file = join(dir, 'cache.sqlite');
  const ids = Array.from({ length: extras + 1 }, () => randomUUID());
  const pages = new Map();
  const author = { object: 'user', type: 'person', id: randomUUID() };
  const children = new Map();
  const denied = new Set();
  const users = new Map([[author.id, author]]);
  const calls = [];
  const controls = { incompleteSource: null, maxPageSize: 100 };
  const connections = new Set();
  function closeConnections() {
    for (const db of connections) db.close();
    connections.clear();
  }
  t.after(() => {
    closeConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  function page(title, source = ids[0], edited = epoch) {
    const result = {
      id: randomUUID(),
      object: 'page',
      created_by: author,
      last_edited_by: author,
      last_edited_time: edited,
      parent: { type: 'data_source_id', data_source_id: source },
      in_trash: false,
      properties: {
        Name: { id: 'title', type: 'title', title: rich(title) },
        Related: { id: 'rel', type: 'relation', has_more: false, relation: [] },
      },
    };
    pages.set(result.id, result);
    return result;
  }
  function block(parent, type, payload) {
    const result = {
      id: randomUUID(),
      object: 'block',
      type,
      [type]: payload,
      has_children: false,
      last_edited_time: epoch,
    };
    if (parent.object === 'block') parent.has_children = true;
    let group = children.get(parent.id);
    if (!group) children.set(parent.id, (group = []));
    group.push(result);
    return result;
  }
  function start({ concurrent = false, extraDataSourceIds = ids.slice(1) } = {}) {
    if (!concurrent) closeConnections();
    const store = new SqliteStore(file);
    connections.add(store);
    const options = { dataSourceId: ids[0], extraDataSourceIds, enableWrites: false };
    let clock = Date.parse(epoch);
    const api = new NotionApiClient({
      ...options,
      token: 'test',
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        clock += ms;
      },
      fetch: async (input, init) => {
        const url = new URL(input),
          [category, id, action] = url.pathname.slice(4).split('/');
        const body = init.body ? JSON.parse(init.body) : {};
        const projected = url.searchParams.getAll('filter_properties');
        calls.push({ category, id, action, body, projected, method: init.method });
        if (category === 'users' && init.method === 'GET') {
          return users.has(id) ? Response.json(users.get(id)) : Response.json({}, { status: 403 });
        }
        if (category === 'data_sources' && ids.includes(id)) {
          if (action === undefined)
            return Response.json({
              object: 'data_source',
              id,
              properties: {
                ...controls.schema,
                Name: { id: 'title', name: 'Name', type: 'title', title: {} },
                Related: {
                  id: 'rel',
                  name: 'Related',
                  type: 'relation',
                  relation: { data_source_id: ids.at(-1) },
                },
              },
            });
          if (action === 'query' && init.method === 'POST') {
            const since = body.filter?.last_edited_time?.on_or_after;
            const rows = Array.from(pages.values())
              .filter(
                (p) =>
                  p.parent.data_source_id === id &&
                  !p.in_trash &&
                  !denied.has(p.id) &&
                  (!since || p.last_edited_time >= since),
              )
              .sort(
                (l, r) =>
                  l.last_edited_time.localeCompare(r.last_edited_time) || l.id.localeCompare(r.id),
              );
            const offset = Number(body.start_cursor ?? 0),
              end = offset + Math.min(controls.maxPageSize, body.page_size ?? 100);
            if (id === controls.incompleteSource && offset > 0)
              return Response.json(
                { object: 'error', code: 'service_unavailable' },
                { status: 503 },
              );
            return Response.json({
              object: 'list',
              results: rows.slice(offset, end).map((page) =>
                projected.length
                  ? {
                      ...page,
                      properties: Object.fromEntries(
                        Object.entries(page.properties).filter(([, prop]) =>
                          projected.includes(prop.id),
                        ),
                      ),
                    }
                  : page,
              ),
              has_more: end < rows.length,
              next_cursor: end < rows.length ? String(end) : null,
            });
          }
        }
        if (category === 'pages' && !action && init.method === 'GET') {
          if (denied.has(id) || !pages.has(id))
            return Response.json({ object: 'error', code: 'object_not_found' }, { status: 404 });
          controls.beforePageRead?.(pages.get(id));
          return Response.json(pages.get(id));
        }
        if (category === 'blocks' && action === 'children' && init.method === 'GET') {
          const response = Response.json({
            object: 'list',
            results: children.get(id) ?? [],
            has_more: false,
            next_cursor: null,
          });
          await controls.afterBlockRead?.(id);
          return response;
        }
        throw new Error('Unexpected simulated Notion request ' + init.method + ' ' + url.pathname);
      },
    });
    return { store, api, service: new KnowledgeService(store, api, options) };
  }
  return { ids, file, page, block, denied, users, calls, controls, start };
}
