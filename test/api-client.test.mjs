import assert from 'node:assert/strict';
import test from 'node:test';
import { NotionApiClient, isPageUnavailable } from '../dist/notion/api-client.js';
import { canonicalHash, DefinitiveWriteError, UncertainWriteError } from '../dist/domain/types.js';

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
      assert.equal(init.headers['Notion-Version'], '2026-03-11');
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

test('a cognitive-only guarded update maps changed properties and skips repeated remote writes', async () => {
  const defs = {
    ...schema.properties,
    Tier: { type: 'select' },
    'Epistemic Status': { type: 'select' },
    'Valid Until': { type: 'date' },
    'Superseded By': { type: 'relation' },
  };
  const remote = structuredClone(page);
  remote.properties.Tier = { type: 'select', select: { id: 'tier', name: 'Semantic' } };
  remote.properties['Valid Until'] = { type: 'date', date: null };
  const { client, calls } = fixture(({ path, method, body }) => {
    if (path === 'data_sources/' + dataSource) return { ...schema, properties: defs };
    if (path === 'blocks/' + pageId + '/children') return list([]);
    assert.equal(path, 'pages/' + pageId);
    if (method === 'PATCH') {
      for (const [key, v] of Object.entries(body.properties)) {
        remote.properties[key] = { type: defs[key].type, ...v };
      }
    }
    return remote;
  });
  const target = uuid(9);
  const desired = {
    memory_tier: 'semantic',
    epistemic_status: 'superseded',
    valid_until: edited,
    superseded_by_page_id: target,
  };
  const before = await client.getPage(pageId);
  assert.equal(before.source.memory_tier, 'semantic');
  await client.updatePage(pageId, desired, before);
  assert.deepEqual(calls.find((c) => c.method === 'PATCH').body.properties, {
    'Epistemic Status': { select: { name: 'superseded' } },
    'Valid Until': { date: { start: edited } },
    'Superseded By': { relation: [{ id: target }] },
  });
  const current = await client.getPage(pageId);
  assert.equal(current.source.superseded_by_page_id, target);
  assert.equal(current.source.epistemic_status, 'superseded');
  assert.equal((await client.updatePage(pageId, desired, current)).noChanges, true);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
});

test('a memory write repeats its authorization guard after a rate limit and before nested appends', async () => {
  let authorized = true;
  const check = () => {
    if (!authorized) throw new DefinitiveWriteError('Source changed');
  };
  const throttled = fixture(({ path }) => {
    if (path === 'data_sources/' + dataSource) return schema;
    assert.equal(path, 'pages');
    authorized = false;
    return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
  });
  await assert.rejects(
    throttled.client.createPage({ title: 'Recall' }, check),
    DefinitiveWriteError,
  );
  assert.equal(throttled.calls.filter((c) => c.method === 'POST').length, 1);
  authorized = true;
  const accepted = fixture(({ path }) => {
    if (path === 'data_sources/' + dataSource) return schema;
    assert.equal(path, 'pages');
    authorized = false;
    return { id: pageId };
  });
  const blocks = Array.from({ length: 101 }, () => ({ type: 'paragraph', text: 'Evidence' }));
  const observed = [];
  await assert.rejects(
    accepted.client.createPage({ title: 'Reflection', blocks }, check, (id) => observed.push(id)),
    UncertainWriteError,
  );
  assert.deepEqual(observed, [pageId]);
  assert.deepEqual(
    accepted.calls.map((c) => c.method),
    ['GET', 'POST'],
  );
  assert.deepEqual(accepted.calls[1].body.children, []);
});

test('guarded merges fence the first and every subsequent reconciled mutation', async () => {
  const data = fixture(({ path, method }) => {
    if (path === 'data_sources/' + dataSource) return schema;
    if (path === 'pages/' + pageId) return page;
    if (method === 'GET' && path === 'blocks/' + pageId + '/children')
      return list([
        block(90, 'paragraph', { rich_text: rich('first') }),
        block(91, 'paragraph', { rich_text: rich('second') }),
      ]);
    assert.equal(method, 'PATCH');
    return { id: uuid(90) };
  });
  const current = await data.client.getPage(pageId);
  const input = { markdown: 'first edited\n\nsecond edited' };
  class Revoked extends DefinitiveWriteError {}
  const revoked = () => {
    throw new Revoked('Scope changed');
  };
  await assert.rejects(data.client.updatePage(pageId, input, current, revoked), Revoked);
  assert.equal(data.calls.filter((c) => c.method === 'PATCH').length, 0);
  let sent = 0;
  await assert.rejects(
    data.client.updatePage(pageId, input, current, () => {
      if (sent++) revoked();
    }),
    UncertainWriteError,
  );
  assert.equal(data.calls.filter((c) => c.method === 'PATCH').length, 1);
});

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

test('refreshes the signed URL of a nested hosted asset under its current registered page', async () => {
  const fileUrl = 'https://objects.example/assets/clip.mp4';
  const expiry = '2026-01-02T09:00:00.000Z';
  const target = {
    block_id: uuid(5),
    page_id: pageId,
    modality: 'video',
    original_url: fileUrl + '?old',
  };
  const media = {
    ...block(5, 'video', { type: 'file', file: { url: fileUrl + '?fresh', expiry_time: expiry } }),
    parent: { type: 'block_id', block_id: uuid(4) },
  };
  const container = {
    ...block(4, 'toggle', {}, true),
    parent: { type: 'page_id', page_id: pageId },
  };
  let source = dataSource;
  const { client, calls } = fixture(({ path }) => {
    if (path === 'blocks/' + target.block_id) return media;
    if (path === 'blocks/' + uuid(4)) return container;
    if (path === 'pages/' + pageId)
      return { ...page, parent: { type: 'data_source_id', data_source_id: source } };
    assert.fail(path);
  });
  assert.deepEqual(await client.refreshHostedAsset(target), {
    original_url: fileUrl + '?fresh',
    url_expires_at: expiry,
  });
  assert.deepEqual(
    calls.map((c) => c.path),
    ['blocks/' + target.block_id, 'blocks/' + uuid(4), 'pages/' + pageId],
  );
  source = uuid(100);
  await assert.rejects(client.refreshHostedAsset(target), /outside the configured data sources/);
  source = dataSource;
  container.parent.page_id = uuid(101);
  await assert.rejects(client.refreshHostedAsset(target), /no longer belongs/);
  container.parent.page_id = pageId;
  await assert.rejects(
    client.refreshHostedAsset({ ...target, original_url: fileUrl + '.replaced' }),
    /media was replaced/,
  );
  media.video.file.expiry_time = edited;
  await assert.rejects(client.refreshHostedAsset(target), /current file expiry/);
  container.in_trash = true;
  await assert.rejects(client.refreshHostedAsset(target), /no longer active/);
});

test('ingestion appends native media with full caption at the requested sibling and returns its assigned ID', async () => {
  const caption = '中'.repeat(1999) + '🎥 field notes';
  const url = 'https://cdn.example/cas/abcd';
  const { client, calls } = fixture(({ path, method, body }) => {
    assert.equal(path, 'blocks/' + pageId + '/children');
    assert.equal(method, 'PATCH');
    const [entry] = body.children;
    assert.equal(entry.object, 'block');
    assert.deepEqual(body.position, { type: 'after_block', after_block: { id: uuid(4) } });
    assert.deepEqual(entry[entry.type].external, { url });
    assert.equal(entry[entry.type].caption.map((run) => run.text.content).join(''), caption);
    assert.equal(entry[entry.type].name, entry.type === 'file' ? 'recording.wav' : undefined);
    return list([{ id: uuid(6) }]);
  });
  for (const modality of ['image', 'audio', 'video', 'pdf', 'file']) {
    assert.equal(
      await client.appendMedia(
        pageId,
        { modality, caption, url, filename: 'recording.wav' },
        uuid(4),
      ),
      uuid(6),
    );
  }
  await assert.rejects(
    client.appendMedia(pageId, { modality: 'file', url: 'file:///local' }),
    DefinitiveWriteError,
  );
  assert.equal(calls.length, 5);
});

test('incremental queries keep inclusive timestamps, sorting, cursors; incomplete results fail closed', async () => {
  const { client, calls } = fixture(({ path, body }) => {
    if (path !== query) return schema;
    if (body.start_cursor)
      return {
        ...list([]),
        request_status: { type: 'incomplete', incomplete_reason: 'unknown_incomplete_reason' },
      };
    return list([page], 'cursor1');
  });
  const rows = client.listPages(edited);
  assert.deepEqual((await rows.next()).value, {
    id: pageId,
    last_edited_time: edited,
    properties_hash: canonicalHash(page.properties),
  });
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
  const { client, calls } = fixture(({ method, path }) =>
    method === 'GET'
      ? schema
      : path.startsWith('blocks/')
        ? list([{ id: uuid(90) }])
        : { id: pageId },
  );
  const fields = { title: 'Human readable', blocks: [{ type: 'quote', text: 'Take notes' }] };
  assert.deepEqual(await client.createPage(fields), { id: pageId });
  assert.deepEqual(await client.updatePage(pageId, fields), {
    id: pageId,
    telemetry: { blocksInserted: 1, blocksDeleted: 0, blocksUpdated: 0, blocksUnchanged: 0 },
  });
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

test('append batches 100 siblings at stable positions and flushes four nested levels using returned IDs', async () => {
  const fresh = (text, children = []) => ({
    type: 'bulleted_list_item',
    rich_text: [{ type: 'text', text }],
    children,
  });
  const inserted = new Map();
  let next = 350;
  const { client, calls } = fixture(({ path, body }) => {
    const parent = path.split('/')[1];
    const ids = body.children.map((node) => {
      assert.equal(node.bulleted_list_item.children, undefined);
      assert.equal(node.id, undefined);
      const id = uuid(++next);
      inserted.set(node.bulleted_list_item.rich_text[0].text.content, { id, parent });
      return { id };
    });
    assert.ok(ids.length <= 100);
    return list(ids);
  });
  const levels = fresh('A', [fresh('B', [fresh('C', [fresh('D')])])]);
  const siblings = [levels, ...Array.from({ length: 204 }, (_, i) => fresh(String(i)))];
  const ids = await client.appendBlocks(pageId, siblings, 'start');
  assert.equal(ids.length, 205);
  const rootCalls = calls.filter((c) => c.path === 'blocks/' + pageId + '/children');
  assert.deepEqual(
    rootCalls.map((c) => c.body.children.length),
    [100, 100, 5],
  );
  assert.deepEqual(
    rootCalls.map((c) => c.body.position),
    [
      { type: 'start' },
      { type: 'after_block', after_block: { id: ids[99] } },
      { type: 'after_block', after_block: { id: ids[199] } },
    ],
  );
  for (const [parent, child] of [
    ['A', 'B'],
    ['B', 'C'],
    ['C', 'D'],
  ]) {
    assert.equal(inserted.get(child).parent, inserted.get(parent).id);
  }
});

test('a new table has a real initial native row; later rows target its returned table ID', async () => {
  const rows = ['Name', 'Value'].map((text) => ({
    type: 'table_row',
    cells: [[{ type: 'text', text }]],
    children: [],
  }));
  const table = {
    type: 'table',
    table_width: 1,
    has_column_header: true,
    has_row_header: false,
    children: rows,
  };
  const { client, calls } = fixture(({ path, body }) => {
    if (path === 'blocks/' + pageId + '/children') {
      assert.equal(body.children[0].table.children[0].table_row.cells[0][0].text.content, 'Name');
      return list([{ id: uuid(990) }]);
    }
    assert.equal(path, 'blocks/' + uuid(990) + '/children');
    assert.equal(body.children[0].table_row.cells[0][0].text.content, 'Value');
    return list([{ id: uuid(991) }]);
  });
  assert.deepEqual(await client.appendBlocks(pageId, [table]), [uuid(990)]);
  const invalid = { ...table, children: [rows[0], { ...rows[1], cells: [] }] };
  await assert.rejects(async () => client.appendBlocks(pageId, [invalid]), DefinitiveWriteError);
  assert.equal(calls.length, 2);
});

test('large page creation batches native blocks and classifies failures after creating the page as uncertain', async () => {
  const blocks = Array.from({ length: 102 }, (_, i) => ({ type: 'paragraph', text: 'line ' + i }));
  for (const failLast of [false, true]) {
    let sequence = 1200;
    const { client, calls } = fixture(({ method, path, body }) => {
      if (method === 'GET') return schema;
      if (path === 'pages') {
        assert.deepEqual(body.children, []);
        return { id: pageId };
      }
      if (failLast && body.children.length === 2) return new Response(null, { status: 400 });
      return list(body.children.map(() => ({ id: uuid(++sequence) })));
    });
    const write = client.createPage({ title: 'Many blocks', blocks });
    if (failLast) await assert.rejects(write, UncertainWriteError);
    else assert.deepEqual(await write, { id: pageId });
    assert.deepEqual(
      calls.filter((c) => c.method === 'PATCH').map((c) => c.body.children.length),
      [100, 2],
    );
  }
});

test('block edits use PATCH and DELETE and incomplete successful append receipts remain uncertain', async () => {
  const { client, calls } = fixture(({ method, path }) =>
    path.endsWith('/children') ? list([]) : { id: uuid(90) },
  );
  const caption = { image: { caption: rich('Revised caption') } };
  await client.patchBlock(uuid(90), caption);
  await client.archiveBlock(uuid(90));
  assert.deepEqual(
    calls.map((c) => [c.method, c.path, c.body]),
    [
      ['PATCH', 'blocks/' + uuid(90), caption],
      ['DELETE', 'blocks/' + uuid(90), undefined],
    ],
  );
  await assert.rejects(
    client.appendBlocks(pageId, [{ type: 'divider', children: [] }], 'end'),
    UncertainWriteError,
  );
  assert.equal(calls.length, 3);
});

test('requests split below the UTF-8 payload limit before they reach 100 blocks', async () => {
  let sequence = 2000;
  const { client, calls } = fixture(({ body }) => {
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 500_000);
    return list(body.children.map(() => ({ id: uuid(++sequence) })));
  });
  const nodes = Array.from({ length: 15 }, () => ({
    type: 'paragraph',
    rich_text: [{ type: 'text', text: '\u9f99'.repeat(18000) }],
    children: [],
  }));
  const ids = await client.appendBlocks(pageId, nodes, 'end');
  assert.equal(ids.length, nodes.length);
  assert.ok(calls.length > 1);
});

test('a guarded unchanged Markdown body returns the zero-mutation receipt without touching Notion', async () => {
  const { client, calls } = fixture(({ path }) => {
    if (path.startsWith('data_sources/')) return schema;
    if (path.startsWith('pages/')) return page;
    return list([block(30, 'paragraph', { rich_text: rich('Same text') })]);
  });
  const before = await client.getPage(pageId);
  const reads = calls.length;
  const result = await client.updatePage(
    pageId,
    { title: 'Field notes', markdown: 'Same text' },
    before,
  );
  assert.equal(result.noChanges, true);
  assert.equal(result.telemetry.blocksUnchanged, 1);
  assert.equal(calls.length, reads);
});

test('secondary-source inventory is paginated metadata only; full reads and updates resolve the actual owner', async () => {
  const extra = uuid(95);
  const extraSchema = {
    id: extra,
    properties: { Title: { id: 'title', type: 'title', title: {} } },
  };
  const moved = {
    ...page,
    parent: { type: 'data_source_id', data_source_id: extra },
    properties: { Title: { type: 'title', title: rich('Moved') } },
  };
  const { client, calls } = fixture(
    ({ path, method }) => {
      if (path === 'data_sources/' + extra) return extraSchema;
      if (path.endsWith('/query')) return list([moved]);
      if (path === 'pages/' + pageId && method === 'GET') return moved;
      if (path === 'pages/' + pageId && method === 'PATCH') return moved;
      if (path.endsWith('/children')) return list([]);
      assert.fail(path);
    },
    { extraDataSourceIds: [extra] },
  );
  assert.equal(await client.validateSchema(extra), canonicalHash(extraSchema.properties));
  const inventory = await Array.fromAsync(client.listPages(null, extra, true));
  assert.deepEqual(inventory, [{ id: pageId, last_edited_time: edited }]);
  assert.equal(calls.at(-1).qs.get('filter_properties'), 'title');
  assert.equal(calls.at(-1).body.page_size, 100);
  assert.equal(
    calls.some((c) => c.path.includes('/children')),
    false,
  );
  const snapshot = await client.getPage(pageId, { sourceId: dataSource });
  assert.equal(snapshot.source.data_source_id, extra);
  assert.equal(snapshot.source.title, 'Moved');
  await client.updatePage(pageId, { title: 'Renamed' }, snapshot);
  assert.deepEqual(Object.keys(calls.at(-1).body.properties), ['Title']);
});

test('truncated relation columns hydrate across property pages using the encoded ID and retain the listing fingerprint', async () => {
  const props = {
    ...page.properties,
    Related: { id: '%5C%2F', type: 'relation', has_more: true, relation: [{ id: uuid(91) }] },
  };
  const related = (n) => ({
    object: 'property_item',
    id: '%5C%2F',
    type: 'relation',
    relation: { id: uuid(n) },
  });
  let tail = 92;
  const { client, calls } = fixture(({ path, qs }) => {
    if (path === query) return list([{ ...page, properties: props }]);
    if (path.startsWith('data_sources/')) return schema;
    if (path === `pages/${pageId}`) return { ...page, properties: props };
    if (path === `pages/${pageId}/properties/%5C%2F`)
      return qs.has('start_cursor') ? list([related(tail)]) : list([related(91)], 'cursor2');
    if (path.endsWith('/children')) return list([]);
    assert.fail(path);
  });
  const snap = await client.getPage(pageId);
  assert.equal(snap.listing_properties_hash, canonicalHash(snap.source.raw_properties));
  assert.deepEqual(snap.source.raw_properties.Related.relation, [
    { id: uuid(91) },
    { id: uuid(92) },
  ]);
  assert.equal(snap.source.raw_properties.Related.has_more, false);
  assert.equal(calls.filter((c) => c.path.includes('/properties/')).length, 2);
  calls.length = 0;
  assert.equal(
    (await Array.fromAsync(client.listPages(null)))[0].properties_hash,
    snap.listing_properties_hash,
  );
  tail = 93;
  assert.notEqual(
    (await Array.fromAsync(client.listPages(null)))[0].properties_hash,
    snap.listing_properties_hash,
  );
  assert.ok(calls.every((c) => !c.path.startsWith('blocks/')));
  calls.length = 0;
  await Array.fromAsync(client.listPages(null, dataSource, true));
  assert.ok(calls.every((c) => !c.path.includes('/properties/')));
});

test('incremental traversal reuses unchanged container siblings and full/targeted reads rescan their descendants', async () => {
  const a = uuid(30),
    b = uuid(31);
  let next = false;
  const stamp = '2026-01-02T08:01:00.000Z';
  const { client, calls } = fixture(({ path }) => {
    if (path.startsWith('data_sources/')) return schema;
    if (path.startsWith('pages/')) return { ...page, last_edited_time: next ? stamp : edited };
    if (path === `blocks/${pageId}/children`)
      return list([
        {
          ...block(30, 'toggle', { rich_text: rich('A') }, true),
          last_edited_time: next ? stamp : edited,
        },
        block(31, 'toggle', { rich_text: rich('B') }, true),
      ]);
    if (path === `blocks/${a}/children`)
      return list([block(32, 'paragraph', { rich_text: rich(next ? 'new' : 'old') })]);
    if (path === `blocks/${b}/children`)
      return list([
        block(33, 'audio', {
          type: 'external',
          external: { url: 'https://example.org/audio' },
          caption: rich('clip'),
        }),
      ]);
    assert.fail(path);
  });
  const previous = await client.getPage(pageId);
  calls.length = 0;
  next = true;
  const current = await client.getPage(pageId, { previous });
  assert.equal(current.blocks.find((block) => block.block_id === uuid(32)).plain_text, 'new');
  assert.deepEqual(current.media_assets, previous.media_assets);
  assert.equal(calls.filter((c) => c.path === `blocks/${b}/children`).length, 0);
  assert.equal(calls.filter((c) => c.path === `blocks/${a}/children`).length, 1);
  await client.getPage(pageId);
  assert.equal(calls.filter((c) => c.path === `blocks/${b}/children`).length, 1);
});

test('a verified page-level absence differs from a lost integration, block permissions, or mismatched page reply', async () => {
  const pagePath = 'pages/' + pageId;
  for (const [deny, expected] of [
    ['missing', true],
    ['page-forbidden', true],
    ['global-forbidden', false],
    ['child', false],
    ['identity', false],
  ]) {
    const { client } = fixture(({ path }) => {
      if (deny === 'global-forbidden') return new Response('', { status: 403 });
      if (path === pagePath) {
        if (deny === 'missing' || deny === 'page-forbidden')
          return new Response('', { status: deny === 'missing' ? 404 : 403 });
        return deny === 'identity' ? { ...page, id: uuid(88) } : page;
      }
      if (path.startsWith('data_sources/')) return schema;
      return new Response('', { status: 404 });
    });
    await assert.rejects(client.getPage(pageId), (e) => isPageUnavailable(e) === expected);
  }
});

test('root-scoped access rechecks a moved database before exposing pages or an inventory', async () => {
  const root = uuid(70);
  let moved = false;
  const { client, calls } = fixture(
    ({ path }) => {
      if (path === 'data_sources/' + dataSource)
        return {
          ...schema,
          database_parent: { type: 'page_id', page_id: moved ? uuid(71) : root },
        };
      if (path.startsWith('pages/')) return page;
      return list([]);
    },
    { rootId: root },
  );
  await client.validateSchema();
  moved = true;
  await assert.rejects(client.getPage(pageId), /root page/);
  await assert.rejects(Array.fromAsync(client.listPages(null)), /root page/);
  assert.equal(
    calls.some((call) => call.path.endsWith('/children') || call.path.endsWith('/query')),
    false,
  );
});

test('late query caps deduplicate overlapping passes but preserve changes with identical edit times', async () => {
  const t2 = '2026-01-02T08:01:00.000Z',
    t3 = '2026-01-02T08:02:00.000Z';
  const make = (n, created, label) => ({
    ...page,
    id: uuid(n),
    created_time: created,
    properties: { Name: { id: 'title', type: 'title', title: rich(label) } },
  });
  const a = make(80, edited, 'a'),
    b = make(81, t2, 'b'),
    c = make(82, t2, 'c'),
    d = make(83, t3, 'd');
  const b2 = make(81, t2, 'changed on restart'),
    c2 = make(82, t2, 'changed at boundary');
  const capped = (results) => ({
    ...list(results),
    request_status: { type: 'incomplete', incomplete_reason: 'query_result_limit_reached' },
  });
  for (const inventory of [false, true]) {
    const { client, calls } = fixture(({ path, qs, body }) => {
      if (path === `data_sources/${dataSource}`) return schema;
      assert.equal(path, query, 'metadata queries must not fetch page properties or blocks');
      assert.equal(qs.has('filter_properties'), inventory);
      if (body.sorts[0].timestamp === 'last_edited_time')
        return body.start_cursor ? capped([c]) : list([a, b], 'more');
      if (!body.filter) return capped([a, b2, c]);
      assert.equal(body.filter.created_time.on_or_after, t2);
      return list([b2, c2, d]);
    });
    const rows = await Array.fromAsync(client.listPages(null, dataSource, inventory));
    assert.deepEqual(
      rows.map((r) => r.id),
      (inventory ? [a, b, c, d] : [a, b, b2, c, c2, d]).map((r) => r.id),
    );
    assert.deepEqual(
      rows.map((r) => r.properties_hash),
      inventory
        ? Array(4).fill(undefined)
        : [a, b, b2, c, c2, d].map((r) => canonicalHash(r.properties)),
    );
    assert.equal(calls.filter((call) => call.path === query).length, 4);
  }
});

test('a moved descendant conflicting with a reused branch repairs itself with one full read', async () => {
  const a = uuid(40),
    b = uuid(41),
    child = uuid(43);
  let moved = false;
  const { client, calls } = fixture(({ path }) => {
    if (path.startsWith('data_sources/')) return schema;
    if (path.startsWith('pages/')) return page;
    if (path === `blocks/${pageId}/children`)
      return list([
        block(40, 'toggle', { rich_text: rich('A') }, true),
        {
          ...block(41, 'toggle', { rich_text: rich('B') }, true),
          last_edited_time: moved ? '2026-01-02T08:05:00.000Z' : edited,
        },
      ]);
    if (path === `blocks/${a}/children`)
      return list(
        moved
          ? [block(42, 'divider', {})]
          : [block(42, 'divider', {}), block(43, 'paragraph', { rich_text: rich('moved') })],
      );
    if (path === `blocks/${b}/children`)
      return list(
        moved ? [block(43, 'paragraph', { rich_text: rich('moved') })] : [block(44, 'divider', {})],
      );
    assert.fail(path);
  });
  const before = await client.getPage(pageId);
  calls.length = 0;
  moved = true;
  const after = await client.getPage(pageId, { previous: before });
  assert.equal(after.blocks.find((r) => r.block_id === child).parent_block_id, b);
  assert.equal(after.blocks.filter((r) => r.block_id === child).length, 1);
  assert.equal(calls.filter((c) => c.path === `blocks/${pageId}/children`).length, 2);
});
