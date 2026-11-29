import assert from 'node:assert/strict';
import test from 'node:test';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { DefinitiveWriteError, UncertainWriteError } from '../dist/domain/types.js';

const uuid = (n) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const dataSource = uuid(1);
const pageId = uuid(2);
const edited = '2026-01-02T08:00:00.000Z';
const rich = (text) => [{ type: 'text', plain_text: text, text: { content: text } }];
const schema = { id: dataSource, properties: { Name: { id: 'title', type: 'title', title: {} } } };
const page = {
  id: pageId,
  object: 'page',
  url: 'https://www.notion.so/' + pageId.replaceAll('-', ''),
  parent: { type: 'data_source_id', data_source_id: dataSource },
  last_edited_time: edited,
  properties: { Name: { id: 'title', type: 'title', title: rich('Field notes') } },
};
const block = (n, type, body, has_children = false) => ({
  id: uuid(n),
  object: 'block',
  has_children,
  last_edited_time: edited,
  type,
  [type]: body,
});
const list = (results, next_cursor = null) => ({
  object: 'list',
  results,
  has_more: next_cursor !== null,
  next_cursor,
});
const query = `data_sources/${dataSource}/query`;
const fixture = (handler, options = {}) => {
  const calls = [];
  const delays = [];
  let time = Date.parse(edited);
  const client = new NotionApiClient({
    token: 'test-placeholder',
    dataSourceId: dataSource,
    now: () => time,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
      time += ms;
    },
    fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api.notion.com');
      assert.equal(init.headers['Notion-Version'], '2025-09-03');
      const call = {
        path: url.pathname.slice(4),
        method: init.method,
        qs: url.searchParams,
        body: init.body ? JSON.parse(init.body) : undefined,
        time,
      };
      calls.push(call);
      const result = await handler(call);
      if (result instanceof Response) return result;
      return Response.json(result);
    },
    ...options,
  });
  return { client, calls, delays };
};

test('recurses ordered nested blocks, paginates siblings, and collects hosted and external media', async () => {
  const expiry = '2026-01-02T09:00:00Z';
  const children = (id) => `blocks/${id}/children`;
  const { client, calls } = fixture(({ path, qs }) => {
    if (path === `data_sources/${dataSource}`) return schema;
    if (path === `pages/${pageId}`) return page;
    if (path === children(pageId) && !qs.has('start_cursor'))
      return list([block(3, 'toggle', { rich_text: rich('Expand') }, true)], 'cursor/abc+extra');
    if (path === children(uuid(3)))
      return list([
        block(4, 'image', {
          type: 'file',
          file: { url: 'https://files.example/image.png?sig=abc', expiry_time: expiry },
          caption: rich('photo caption'),
        }),
        block(5, 'audio', {
          type: 'external',
          external: { url: 'https://example.com/lecture.mp3' },
          caption: rich('lecture audio'),
        }),
      ]);
    if (path === children(pageId) && qs.get('start_cursor') === 'cursor/abc+extra')
      return list([
        block(6, 'video', {
          type: 'external',
          external: { url: 'https://example.com/talk.mp4' },
          caption: rich('talk'),
        }),
        block(7, 'child_page', { title: 'Another page' }, true),
      ]);
    assert.fail('unexpected request ' + path);
  });
  const result = await client.getPage(pageId);
  assert.equal(result.source.title, 'Field notes');
  assert.deepEqual(
    result.blocks.map(({ block_id, parent_block_id, position }) => [
      block_id,
      parent_block_id,
      position,
    ]),
    [
      [uuid(3), null, 0],
      [uuid(4), uuid(3), 0],
      [uuid(5), uuid(3), 1],
      [uuid(6), null, 1],
      [uuid(7), null, 2],
    ],
  );
  assert.deepEqual(
    result.media_assets.map((a) => a.modality),
    ['image', 'audio', 'video'],
  );
  assert.equal(result.media_assets[0].url_expires_at, expiry);
  assert.equal(result.media_assets[0].hosting_type, 'notion_hosted');
  assert.equal(result.media_assets[1].hosting_type, 'external');
  assert.match(result.blocks[1].plain_text, /photo caption/i);
  assert.equal(calls.length, 5);
});

test('incremental queries keep inclusive timestamps, sorting, cursors; incomplete results fail closed', async () => {
  const { client, calls } = fixture(({ path, body }) => {
    if (path !== query) return schema;
    if (body.start_cursor)
      return {
        ...list([]),
        request_status: { type: 'incomplete', incomplete_reason: 'query_result_limit_reached' },
      };
    return list([page], 'cursor1');
  });
  const rows = client.listPages(edited);
  assert.deepEqual((await rows.next()).value, { id: pageId, last_edited_time: edited });
  await assert.rejects(rows.next(), /incomplete/);
  for (const { body } of calls.filter((c) => c.path === query)) {
    assert.deepEqual(body.filter, {
      timestamp: 'last_edited_time',
      last_edited_time: { on_or_after: edited },
    });
    assert.deepEqual(body.sorts, [{ timestamp: 'last_edited_time', direction: 'ascending' }]);
  }
  assert.equal(calls.at(-1).body.start_cursor, 'cursor1');
});

test('repeated cursors and pages outside the configured source fail before unrelated children can be read', async () => {
  const { client, calls } = fixture(({ path }) => {
    if (path === query) return list([], 'same');
    if (path === `pages/${pageId}`)
      return { ...page, parent: { type: 'data_source_id', data_source_id: uuid(9) } };
    return schema;
  });
  await assert.rejects(Array.fromAsync(client.listPages(null)), /cursor/);
  await assert.rejects(client.getPage(pageId), /outside/);
  assert.equal(
    calls.some((c) => c.path.startsWith('blocks/')),
    false,
  );
});

test('root binding accepts only a database directly below the configured page', async () => {
  const rootId = uuid(10),
    dbId = uuid(11);
  const { client, calls } = fixture(
    ({ path }) =>
      path === `databases/${dbId}`
        ? { parent: { type: 'page_id', page_id: uuid(12) } }
        : { ...schema, parent: { type: 'database_id', database_id: dbId } },
    { rootId },
  );
  await assert.rejects(client.validateSchema(), /root/);
  assert.deepEqual(
    calls.map((c) => c.path),
    [`data_sources/${dataSource}`, `databases/${dbId}`],
  );
  const direct = fixture(
    () => ({ ...schema, database_parent: { type: 'page_id', page_id: rootId } }),
    { rootId },
  );
  await direct.client.validateSchema();
  assert.equal(direct.calls.length, 1);
});

test('429 honors Retry-After seconds and jitter; retries remain bounded with exponential backoff', async () => {
  let attempts = 0;
  const { client, calls } = fixture(() => {
    attempts++;
    return attempts === 3
      ? schema
      : new Response('', { status: 429, headers: attempts === 1 ? { 'Retry-After': '2' } : {} });
  });
  await client.validateSchema();
  assert.equal(attempts, 3);
  assert.ok(calls[1].time - calls[0].time >= 2100);
  assert.ok(calls[2].time - calls[1].time >= 600);
  const busy = fixture(() => new Response('', { status: 429, headers: { 'Retry-After': '0' } }));
  await assert.rejects(busy.client.validateSchema(), /429/);
  assert.equal(busy.calls.length, 5);
});

test('initial burst permits concurrency, then admissions wait for bucket refill', async () => {
  let active = 0,
    peak = 0;
  const { client, calls } = fixture(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return schema;
  });
  await Promise.all(Array.from({ length: 6 }, () => client.validateSchema()));
  assert.equal(peak, 3);
  assert.equal(calls[0].time, calls[2].time);
  assert.ok(calls[5].time - calls[0].time >= 1000);
});

test('native page creation, property and block append, and trash use Notion endpoints', async () => {
  const { client, calls } = fixture(({ method }) => (method === 'GET' ? schema : { id: pageId }));
  const fields = { title: 'Human readable', blocks: [{ type: 'quote', text: 'Take notes' }] };
  assert.deepEqual(await client.createPage(fields), { id: pageId });
  assert.deepEqual(await client.updatePage(pageId, fields), { id: pageId });
  assert.deepEqual(await client.archivePage(pageId), { id: pageId });
  const writes = calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(
    writes.map((c) => [c.method, c.path]),
    [
      ['POST', 'pages'],
      ['PATCH', `pages/${pageId}`],
      ['PATCH', `blocks/${pageId}/children`],
      ['PATCH', `pages/${pageId}`],
    ],
  );
  assert.equal(writes[0].body.parent.data_source_id, dataSource);
  assert.equal(writes[0].body.properties.Name.title[0].text.content, 'Human readable');
  assert.equal(writes[0].body.children[0].quote.rich_text[0].text.content, 'Take notes');
  assert.deepEqual(writes.at(-1).body, { in_trash: true });
});

test('ambiguous or partial writes are not repeated, rejected writes are distinguished', async () => {
  for (const [status, klass] of [
    [400, DefinitiveWriteError],
    [503, UncertainWriteError],
  ]) {
    const { client, calls } = fixture(({ method }) =>
      method === 'GET' ? schema : new Response('', { status }),
    );
    await assert.rejects(client.createPage({ title: 'test' }), klass);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  }
  const { client, calls } = fixture(({ method, path }) =>
    method === 'GET'
      ? schema
      : path.startsWith('blocks/')
        ? new Response('', { status: 400 })
        : { id: pageId },
  );
  await assert.rejects(
    client.updatePage(pageId, { title: 'edit', blocks: [{ type: 'paragraph', text: 'append' }] }),
    UncertainWriteError,
  );
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 2);
});

test('synced copies retain their reference but descendants are indexed only under the original', async () => {
  const original = uuid(40);
  const copy = uuid(41);
  const child = uuid(42);
  const reference = { type: 'block_id', block_id: original };
  const { client, calls } = fixture(({ path }) => {
    if (path === `data_sources/${dataSource}`) return schema;
    if (path === `pages/${pageId}`) return page;
    if (path === `blocks/${pageId}/children`)
      return list([
        block(40, 'synced_block', { synced_from: null }, true),
        block(41, 'synced_block', { synced_from: reference }, true),
      ]);
    if (path === `blocks/${original}/children`)
      return list([block(42, 'paragraph', { rich_text: rich('owned content') })]);
    assert.fail('unexpected walk through reference ' + path);
  });
  const { blocks } = await client.getPage(pageId);
  assert.deepEqual(
    blocks.map((b) => b.block_id),
    [original, child, copy],
  );
  assert.equal(blocks[1].parent_block_id, original);
  assert.deepEqual(blocks[2].rich_metadata.synced_from, reference);
  assert.equal(
    calls.some((c) => c.path === `blocks/${copy}/children`),
    false,
  );
});
