import test from 'node:test';
import assert from 'node:assert/strict';
import { NotionClient, schemaProperties } from '../dist/notion/client.js';
import { Store } from '../dist/local-store/store.js';
import { Reader } from '../dist/read/service.js';
import { Writer } from '../dist/write/service.js';
const root = '11111111-1111-4111-8111-111111111111',
  ds = '22222222-2222-4222-8222-222222222222',
  db = '33333333-3333-4333-8333-333333333333',
  id = '44444444-4444-4444-8444-444444444444',
  id2 = '55555555-5555-4555-8555-555555555555';
const input = {
  title: '记忆 SQLite',
  kind: 'fact',
  scope: 'personal',
  tags: ['测试'],
  source: 'synthetic',
  markdown: '明确的事实',
};
const rich = (text) => ({ rich_text: text ? [{ plain_text: text }] : [] });
function props(value = input) {
  return {
    Name: { title: [{ plain_text: value.title }] },
    Type: { select: { name: value.kind } },
    Scope: rich(value.scope),
    Tags: { multi_select: value.tags.map((name) => ({ name })) },
    Source: rich(value.source),
    Status: { select: { name: 'active' } },
    SchemaVersion: { number: 1 },
    OperationId: rich(''),
    OperationHash: rich(''),
    CreationOperationId: rich(''),
    CreationOperationHash: rich(''),
  };
}
function page(pageId = id) {
  return {
    object: 'page',
    id: pageId,
    last_edited_time: '2026-10-01T00:00:00.000Z',
    in_trash: false,
    is_archived: false,
    parent: { type: 'data_source_id', data_source_id: ds },
    properties: props(),
  };
}
const response = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers });
function fixture() {
  const pages = new Map([[id, page()]]),
    bodies = new Map([[id, input.markdown]]),
    calls = [];
  let tick = 0;
  let hook;
  const normalized = (properties) =>
    Object.fromEntries(
      Object.entries(properties).map(([name, p]) => [
        name === 'title' ? 'Name' : name,
        p.rich_text
          ? {
              rich_text: p.rich_text.map((t) => ({
                plain_text: t.text.content,
              })),
            }
          : p.title
            ? { title: p.title.map((t) => ({ plain_text: t.text.content })) }
            : p,
      ]),
    );
  const fetcher = async (url, init) => {
    assert.ok(url.startsWith('https://api.notion.com/v1/'));
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['Notion-Version'], '2026-03-11');
    const path = new URL(url).pathname.replace('/v1/', ''),
      method = init.method,
      body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    const standard = () => {
      if (path.startsWith('blocks/'))
        return response({ results: [], has_more: false, next_cursor: null });
      if (path === `pages/${root}`)
        return response({
          ...page(root),
          parent: { type: 'workspace' },
          properties: {},
        });
      if (path === `data_sources/${ds}`)
        return response({
          parent: { type: 'database_id', database_id: db },
          in_trash: false,
          properties: Object.fromEntries(
            Object.entries(schemaProperties).map(([key, type]) => [
              key,
              { type, ...(key === 'Name' ? { id: 'title' } : {}) },
            ]),
          ),
        });
      if (path === `databases/${db}`)
        return response({
          parent: { type: 'page_id', page_id: root },
          in_trash: false,
        });
      if (path.endsWith('/query')) {
        let rows = [...pages.values()].filter(
          (p) => !p.in_trash && p.is_archived === !!body.is_archived,
        );
        if (body.filter)
          rows = rows.filter(
            (p) =>
              p.properties[body.filter.property].rich_text[0]?.plain_text ===
              body.filter.rich_text.equals,
          );
        return response({ results: rows, has_more: false, next_cursor: null });
      }
      if (path === 'pages' && method === 'POST') {
        const p = page(id2);
        p.properties = normalized(body.properties);
        pages.set(id2, p);
        bodies.set(id2, body.markdown);
        return response(p);
      }
      const pageId = path.split('/')[1],
        p = pages.get(pageId);
      if (!p) return response({}, 404);
      if (path.endsWith('/markdown')) {
        if (method === 'PATCH') {
          bodies.set(pageId, body.replace_content.new_str);
          p.last_edited_time = `2026-10-01T00:00:${String(++tick).padStart(2, '0')}.000Z`;
        }
        return response({
          markdown: bodies.get(pageId),
          truncated: false,
          unknown_block_ids: [],
        });
      }
      if (method === 'PATCH') {
        p.properties = { ...p.properties, ...normalized(body.properties) };
        p.last_edited_time = `2026-10-01T00:00:${String(++tick).padStart(2, '0')}.000Z`;
      }
      return response(p);
    };
    return hook ? ((await hook({ path, method, body, standard })) ?? standard()) : standard();
  };
  return {
    pages,
    bodies,
    calls,
    setHook(fn) {
      hook = fn;
    },
    client: new NotionClient(
      {
        token: 'synthetic-test-token',
        rootId: root,
        dataSourceId: ds,
        writeEncoding: 'legacy-markdown',
      },
      fetcher,
      0,
    ),
  };
}
const signal = () => AbortSignal.timeout(5000);
test('complete pagination and stable markdown reads produce a full snapshot', async () => {
  const f = fixture();
  f.pages.set(id2, page(id2));
  f.bodies.set(id2, '第二条');
  f.setHook(({ path, body }) =>
    path.endsWith('/query')
      ? response({
          results: [f.pages.get(body.start_cursor ? id2 : id)],
          has_more: !body.start_cursor,
          next_cursor: body.start_cursor ? null : 'cursor2',
        })
      : undefined,
  );
  assert.equal((await f.client.snapshot([], signal())).length, 2);
});
test('incomplete, looping pagination, truncated markdown and schema drift fail closed', async () => {
  for (const mode of ['capped', 'loop', 'truncated', 'unknown', 'schema']) {
    const f = fixture();
    f.setHook(({ path }) => {
      if (mode === 'schema' && path === `data_sources/${ds}`)
        return response({
          parent: { type: 'database_id', database_id: db },
          in_trash: false,
          properties: {},
        });
      if (path.endsWith('/query') && ['capped', 'loop'].includes(mode))
        return response({
          results: [],
          has_more: mode === 'loop',
          next_cursor: 'same',
          request_status: {
            type: mode === 'capped' ? 'incomplete' : 'complete',
          },
        });
      if (path.endsWith('/markdown') && ['truncated', 'unknown'].includes(mode))
        return response({
          markdown: 'partial',
          truncated: mode === 'truncated',
          unknown_block_ids: mode === 'unknown' ? [id2] : [],
        });
    });
    if (['truncated', 'unknown'].includes(mode)) {
      assert.deepEqual(await f.client.snapshot([], signal()), []);
      assert.equal(f.client.snapshotDiagnostics().quarantined[0].reason, 'unsupported-content');
    } else
      await assert.rejects(
        f.client.snapshot([], signal()),
        (error) => ['INCOMPLETE', 'CONFIG'].includes(error.code),
        mode,
      );
  }
});
test('missing rows require evidence: 404 fails, moved/archived rows leave the snapshot', async () => {
  for (const mode of ['404', 'moved', 'archived', 'still-active']) {
    const f = fixture();
    const previous = await f.client.snapshot([], signal());
    f.setHook(({ path }) => {
      if (path.endsWith('/query'))
        return response({ results: [], has_more: false, next_cursor: null });
      if (path === `pages/${id}`) {
        const p = structuredClone(f.pages.get(id));
        if (mode === '404') return response({}, 404);
        if (mode === 'moved') p.parent = { type: 'page_id', page_id: root };
        if (mode === 'archived') p.is_archived = true;
        return response(p);
      }
    });
    if (['404', 'still-active'].includes(mode))
      await assert.rejects(f.client.snapshot(previous, signal()));
    else assert.deepEqual(await f.client.snapshot(previous, signal()), []);
  }
});
test('mid-snapshot change and root movement are rejected', async () => {
  const f = fixture();
  f.setHook(({ path }) =>
    path === `pages/${id}`
      ? response({
          ...f.pages.get(id),
          last_edited_time: '2026-10-02T00:00:00Z',
        })
      : undefined,
  );
  await assert.rejects(f.client.snapshot([], signal()), { code: 'CONFLICT' });
  const g = fixture();
  g.setHook(({ path }) =>
    path === `databases/${db}`
      ? response({ parent: { type: 'page_id', page_id: id2 }, in_trash: false })
      : undefined,
  );
  await assert.rejects(g.client.snapshot([], signal()), { code: 'ACCESS' });
});
test('revoked permission preserves prior snapshot but blocks reads', async (t) => {
  const f = fixture(),
    store = new Store(':memory:', 'test');
  t.after(() => store.close());
  const r = new Reader(store, f.client);
  await r.get(id);
  f.setHook(() => response({ message: 'secret must not escape' }, 403));
  r.invalidate();
  await assert.rejects(r.get(id), { code: 'ACCESS' });
  assert.equal(store.all().length, 1);
  assert.equal(r.status().stale, true);
  assert.equal(r.status().error, 'ACCESS');
});
test('rate-limited reads retry, writes are never automatically retried', async () => {
  const f = fixture();
  let attempts = 0;
  f.setHook(({ path }) =>
    path === `pages/${root}` && attempts++ === 0
      ? response({}, 429, { 'retry-after': '0' })
      : undefined,
  );
  await f.client.snapshot([], signal());
  assert.ok(attempts >= 2);
  const g = fixture();
  let mutations = 0;
  g.setHook(({ path, method }) => {
    if (path === 'pages' && method === 'POST') {
      mutations++;
      return response({}, 503);
    }
  });
  await assert.rejects(g.client.execute({ kind: 'create', operationId: 'op', input }, signal()), {
    code: 'UNCERTAIN',
  });
  assert.equal(mutations, 1);
});
test('protocol fixture exercises create, revise conflict, revise, logical archive and journal replay', async (t) => {
  const f = fixture(),
    store = new Store(':memory:', 'test');
  t.after(() => store.close());
  const reader = new Reader(store, f.client),
    writer = new Writer(store, reader, f.client);
  const created = await writer.write({
    kind: 'create',
    operationId: 'create1',
    input,
  });
  assert.equal(created.id, id2);
  const before = f.calls.filter((c) => c.method === 'PATCH').length;
  await assert.rejects(
    writer.write({
      kind: 'revise',
      operationId: 'bad-revision',
      id: id2,
      expectedRevision: 'wrong',
      input,
    }),
    { code: 'CONFLICT' },
  );
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, before);
  const revised = await writer.write({
    kind: 'revise',
    operationId: 'revise1',
    id: id2,
    expectedRevision: created.revision,
    input: { ...input, title: '修订记忆', markdown: '新的事实' },
  });
  assert.notEqual(revised.revision, created.revision);
  const archive = {
    kind: 'archive',
    operationId: 'archive1',
    id: id2,
    expectedRevision: revised.revision,
  };
  assert.equal((await writer.write(archive)).archived, true);
  assert.equal((await writer.write(archive)).archived, true);
  assert.equal(f.pages.get(id2).properties.Status.select.name, 'archived');
  assert.equal(f.pages.get(id2).in_trash, false);
});
test('accepted final activation plus network failure reconciles; partial revise stays uncertain without replay', async (t) => {
  const f = fixture(),
    store = new Store(':memory:', 'test');
  t.after(() => store.close());
  const reader = new Reader(store, f.client),
    writer = new Writer(store, reader, f.client);
  let creates = 0;
  f.setHook(({ path, method, body, standard }) => {
    if (path === 'pages' && method === 'POST') creates++;
    if (
      path === `pages/${id2}` &&
      method === 'PATCH' &&
      body.properties.Status?.select.name === 'active'
    ) {
      standard();
      throw Error('connection lost after final activation');
    }
  });
  const created = await writer.write({
    kind: 'create',
    operationId: 'create-timeout',
    input,
  });
  assert.equal(creates, 1);
  f.setHook(({ method, path }) =>
    method === 'PATCH' && !path.endsWith('/markdown') ? response({}, 503) : undefined,
  );
  const request = {
    kind: 'revise',
    operationId: 'partial',
    id: id2,
    expectedRevision: created.revision,
    input: { ...input, markdown: 'changed before timeout' },
  };
  await assert.rejects(writer.write(request), { code: 'UNCERTAIN' });
  const mutations = f.calls.filter((c) => c.method === 'PATCH').length;
  await assert.rejects(writer.write(request), { code: 'UNCERTAIN' });
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, mutations);
});

test('immutable creation marker prevents duplicate create on another device after revision or archive', async (t) => {
  for (const mode of ['revise', 'archive']) {
    const f = fixture(),
      first = new Store(':memory:', 'first'),
      second = new Store(':memory:', 'second');
    t.after(() => {
      first.close();
      second.close();
    });
    const a = new Writer(first, new Reader(first, f.client), f.client),
      b = new Writer(second, new Reader(second, f.client), f.client);
    const create = { kind: 'create', operationId: 'immutable-create', input };
    const result = await a.write(create);
    if (mode === 'revise')
      await a.write({
        kind: 'revise',
        operationId: 'later',
        id: id2,
        expectedRevision: result.revision,
        input: { ...input, markdown: 'changed' },
      });
    else f.pages.get(id2).is_archived = true;
    await assert.rejects(b.write(create), { code: 'UNCERTAIN' });
    assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 1);
  }
});
test('pending remote update cannot become a fresh cross-device snapshot', async () => {
  const f = fixture();
  f.pages.get(id).properties.Status.select.name = 'updating';
  assert.deepEqual(await f.client.snapshot([], signal()), []);
  assert.equal(f.client.snapshotDiagnostics().quarantined.length, 1);
});

test('Retry-After over local budget fails without retrying early', async () => {
  const f = fixture();
  let attempts = 0;
  f.setHook(() => {
    attempts++;
    return response({}, 429, { 'retry-after': '180' });
  });
  await assert.rejects(f.client.snapshot([], signal()), { code: 'REMOTE' });
  assert.equal(attempts, 1);
});
test('long Retry-After respects cancellation without early second request', async () => {
  const f = fixture();
  let attempts = 0;
  f.setHook(() => {
    attempts++;
    return response({}, 429, { 'retry-after': '60' });
  });
  await assert.rejects(f.client.snapshot([], AbortSignal.timeout(30)));
  assert.equal(attempts, 1);
});
