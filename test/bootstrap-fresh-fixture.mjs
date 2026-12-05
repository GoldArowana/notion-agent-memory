import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './subprocess-env.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/bootstrap-fresh-notion.ts', import.meta.url));
const preload = new URL('./bootstrap-fresh-preload.mjs', import.meta.url).href;
const actor = { object: 'user', type: 'person', id: randomUUID() };
const bot = { object: 'user', type: 'bot', id: randomUUID() };
export const rich = (text) => [{ type: 'text', text: { content: text }, plain_text: text }];
export const plain = (spans) =>
  (spans ?? []).map((span) => span.plain_text ?? span.text?.content ?? '').join('');
const parent = (type, id) => ({ type, [type]: id });
const paginate = (results) => ({ object: 'list', results, has_more: false, next_cursor: null });

function schema(properties) {
  return Object.fromEntries(
    Object.entries(properties).map(([name, raw]) => {
      const type = raw.type ?? Object.keys(raw)[0];
      return [
        name,
        { id: raw.id ?? (type === 'title' ? 'title' : randomUUID()), name, type, ...raw },
      ];
    }),
  );
}

export async function bootstrapFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-fresh-bootstrap-'));
  const cache = join(dir, 'bootstrap.sqlite');
  const pages = new Map(),
    databases = new Map(),
    sources = new Map(),
    children = new Map(),
    requests = [];
  const errors = [];
  const faults = { intercept: null };
  let tick = 0;
  const time = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString();
  const childrenOf = (id) => children.get(id) ?? [];
  function insert(id, block) {
    if (!children.has(id)) children.set(id, []);
    children.get(id).push(block);
  }
  function append(id, raw) {
    const block = {
      ...structuredClone(raw),
      object: 'block',
      id: randomUUID(),
      type: raw.type ?? Object.keys(raw).find((k) => k !== 'object'),
      parent: parent(pages.has(id) ? 'page_id' : 'block_id', id),
      in_trash: false,
      last_edited_time: time(),
    };
    const nested = block[block.type].children ?? [];
    delete block[block.type].children;
    block.has_children = nested.length > 0;
    insert(id, block);
    for (const child of nested) append(block.id, child);
    return block;
  }
  function page(owner, title, { properties = {}, auth = actor } = {}) {
    const row = {
      object: 'page',
      id: randomUUID(),
      parent: owner,
      properties: { Name: { id: 'title', type: 'title', title: rich(title) }, ...properties },
      created_by: auth,
      last_edited_by: auth,
      created_time: time(),
      last_edited_time: time(),
      in_trash: false,
      archived: false,
    };
    row.url = 'https://www.notion.so/' + row.id.replaceAll('-', '');
    pages.set(row.id, row);
    if (owner.type === 'page_id')
      insert(owner.page_id, {
        object: 'block',
        id: row.id,
        type: 'child_page',
        has_children: true,
        child_page: { title },
        parent: owner,
      });
    return row;
  }
  function database(owner, title, properties = { Name: { title: {} } }, description = []) {
    const db = {
      object: 'database',
      id: randomUUID(),
      parent: parent('page_id', owner),
      title: rich(title),
      description,
      in_trash: false,
      archived: false,
      last_edited_time: time(),
    };
    const source = {
      object: 'data_source',
      id: randomUUID(),
      title: db.title,
      parent: parent('database_id', db.id),
      database_parent: db.parent,
      properties: schema(properties),
      in_trash: false,
      archived: false,
    };
    db.data_sources = [{ id: source.id, name: title }];
    databases.set(db.id, db);
    sources.set(source.id, source);
    for (const [name, column] of Object.entries(source.properties)) {
      if (column.type !== 'relation' || column.relation.type !== 'dual_property') continue;
      const target = sources.get(column.relation.data_source_id);
      assert.ok(target, 'relation requires real target data_source_id');
      column.relation.database_id = target.parent.database_id;
      const inverseId = randomUUID(),
        inverseName = title;
      column.relation.dual_property = {
        synced_property_id: inverseId,
        synced_property_name: inverseName,
      };
      target.properties[inverseName] = {
        id: inverseId,
        name: inverseName,
        type: 'relation',
        relation: {
          type: 'dual_property',
          data_source_id: source.id,
          database_id: db.id,
          dual_property: { synced_property_id: column.id, synced_property_name: name },
        },
      };
    }
    insert(owner, {
      object: 'block',
      id: db.id,
      type: 'child_database',
      has_children: false,
      child_database: { title },
      parent: db.parent,
    });
    return { db, source };
  }
  const root = page(parent('workspace', true), 'Agent 共享记忆');
  const outside = page(parent('workspace', true), 'Another workspace root');

  const server = createServer(async (req, res) => {
    const reply = (code, payload) =>
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    try {
      assert.equal(req.headers.authorization, 'Bearer fixture-bootstrap');
      const url = new URL(req.url, 'http://localhost');
      const [kind, id, action] = url.pathname.replace(/^\/(?:notion\/)?v1\//, '').split('/');
      const pieces = [];
      for await (const piece of req) pieces.push(piece);
      const body = pieces.length ? JSON.parse(Buffer.concat(pieces).toString()) : {};
      const entry = { method: req.method, kind, id, action, body };
      requests.push(entry);
      const failure = faults.intercept?.(entry);
      if (failure)
        return reply(failure, {
          object: 'error',
          status: failure,
          code: failure === 409 ? 'conflict_error' : 'validation_error',
          message: 'Synthetic Notion rejection',
        });
      if (kind === 'users' && id === 'me') return reply(200, bot);
      if (kind === 'databases' && req.method === 'POST' && !id) {
        assert.ok(pages.has(body.parent.page_id));
        const initial = body.initial_data_source ?? { properties: body.properties };
        const { db } = database(
          body.parent.page_id,
          plain(body.title),
          initial.properties,
          body.description,
        );
        return reply(200, db);
      }
      if (kind === 'data_sources' && sources.has(id)) {
        const source = sources.get(id);
        if (action === 'query')
          return reply(
            200,
            paginate(
              [...pages.values()].filter((p) => {
                if (p.in_trash || p.parent.data_source_id !== id) return false;
                if (!body.filter?.property) return true;
                assert.equal(body.filter.property, 'Source');
                return p.properties.Source?.url === body.filter.url.equals;
              }),
            ),
          );
        if (req.method === 'PATCH') Object.assign(source.properties, schema(body.properties));
        return reply(200, source);
      }
      if (kind === 'databases' && databases.has(id)) {
        const db = databases.get(id);
        if (req.method === 'PATCH') {
          Object.assign(db, body);
          if (body.in_trash !== undefined || body.archived !== undefined)
            db.in_trash = db.archived = body.in_trash ?? body.archived;
        }
        return reply(200, db);
      }
      if (kind === 'pages' && req.method === 'POST' && !id) {
        assert.ok(sources.has(body.parent.data_source_id), 'destination must be a known source');
        const columns = sources.get(body.parent.data_source_id).properties;
        const props = Object.fromEntries(
          Object.entries(body.properties).map(([key, v]) => {
            assert.ok(columns[key], 'unknown page column ' + key);
            return [key, { id: columns[key].id, type: columns[key].type, ...v }];
          }),
        );
        const row = page(body.parent, '', { properties: props, auth: bot });
        for (const child of body.children ?? []) append(row.id, child);
        return reply(200, row);
      }
      if (kind === 'pages' && pages.has(id)) {
        const row = pages.get(id);
        if (action === 'markdown' && req.method === 'GET') {
          return reply(200, {
            object: 'page_markdown',
            id,
            markdown: childrenOf(id)
              .map((block) => plain(block[block.type].rich_text))
              .join('\n\n'),
            truncated: false,
            unknown_block_ids: [],
          });
        }
        if (req.method === 'PATCH') {
          if (body.properties) Object.assign(row.properties, body.properties);
          if (body.in_trash !== undefined || body.archived !== undefined)
            row.in_trash = row.archived = body.in_trash ?? body.archived;
          row.last_edited_time = time();
        }
        return reply(200, row);
      }
      if (kind === 'blocks' && action === 'children') {
        if (req.method === 'PATCH')
          return reply(200, paginate(body.children.map((b) => append(id, b))));
        return reply(
          200,
          paginate(
            childrenOf(id).filter(
              (block) =>
                !block.in_trash &&
                !databases.get(block.id)?.in_trash &&
                !pages.get(block.id)?.in_trash,
            ),
          ),
        );
      }
      if (kind === 'blocks' && databases.has(id)) {
        const db = databases.get(id);
        if (req.method === 'DELETE' || body.archived || body.in_trash)
          db.in_trash = db.archived = true;
        return reply(200, {
          object: 'block',
          type: 'child_database',
          id,
          in_trash: db.in_trash,
          child_database: { title: plain(db.title) },
          parent: db.parent,
        });
      }
      return reply(404, { object: 'error', code: 'object_not_found', message: 'Not found' });
    } catch (error) {
      errors.push(error.message);
      return reply(500, { message: 'Invalid fixture request' });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  async function run(args = [], env = {}) {
    try {
      const result = await execute(process.execPath, [script, ...args], {
        cwd: dir,
        windowsHide: true,
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        env: {
          ...fixtureEnv(),
          NODE_OPTIONS: '--import=' + preload,
          BOOTSTRAP_FIXTURE_ORIGIN: origin,
          NOTION_ROOT_ID: root.id,
          NOTION_TOKEN: 'fixture-bootstrap',
          KB_CACHE_PATH: cache,
          KB_ASSET_DIR: join(dir, 'assets'),
          ...env,
        },
      });
      return { ...result, code: 0 };
    } catch (e) {
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? String(e) };
    }
  }
  return {
    dir,
    origin,
    cache,
    root,
    outside,
    pages,
    databases,
    sources,
    childrenOf,
    requests,
    faults,
    run,
    page,
    database,
    append,
  };
}
