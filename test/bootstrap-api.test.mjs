import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bootstrapApi, listNotion, readNoteBlocks } from '../dist/notion/bootstrap-api.js';
import { UncertainWriteError } from '../dist/domain/types.js';

const list = (results, next_cursor = null) => ({
  object: 'list',
  has_more: next_cursor !== null,
  next_cursor,
  results,
});

test('bootstrap reads retry once after a transient failure; uncertain writes are never replayed', async (t) => {
  let reads = 0,
    writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.notion.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    if (url.endsWith('/query'))
      return ++reads === 1 ? new Response(null, { status: 503 }) : Response.json(list([]));
    writes++;
    return new Response(null, { status: 503 });
  });
  const request = bootstrapApi('fixture');
  assert.deepEqual(await listNotion(request, 'data_sources/' + randomUUID() + '/query', {}), []);
  assert.equal(reads, 2);
  await assert.rejects(request('POST', 'pages', { properties: {} }), UncertainWriteError);
  assert.equal(writes, 1);
});

test('bootstrap returns only a complete read-only inventory; GET and POST send cursors in the correct location', async () => {
  for (const [path, body] of [
    ['blocks/id/children?mode=1', undefined],
    ['data_sources/id/query', { sorts: [] }],
  ]) {
    let calls = 0;
    const result = await listNotion(
      async (method, path, payload) => {
        const url = new URL('https://api.notion.com/v1/' + path);
        assert.equal(method, body ? 'POST' : 'GET');
        if (body) assert.deepEqual(payload.sorts, []);
        else {
          assert.equal(payload, undefined);
          assert.equal(url.searchParams.get('mode'), '1');
        }
        const cursor = body ? payload.start_cursor : url.searchParams.get('start_cursor');
        assert.equal(cursor ?? null, calls ? 'cursor /+#' : null);
        return ++calls === 1 ? list([{ id: 1 }], 'cursor /+#') : list([{ id: 2 }]);
      },
      path,
      body,
    );
    assert.deepEqual(result, [{ id: 1 }, { id: 2 }]);
  }
  await assert.rejects(
    listNotion(async () => list([], 'again'), 'blocks/id/children'),
    /repeated/,
  );
  for (const status of ['query_result_limit_reached', 'other']) {
    const partial = {
      ...list([{ id: 1 }]),
      request_status: { type: 'incomplete', incomplete_reason: status },
    };
    await assert.rejects(
      listNotion(async () => partial, 'data_sources/id/query', {}),
      /incomplete|limit/,
    );
  }
  await assert.rejects(
    listNotion(async () => ({ ...list([]), next_cursor: 'still more' }), 'blocks/id/children'),
    /invalid/,
  );
});

test('bootstrap expands only owned Notion descendants, treating other pages, databases and synced copies as boundaries', async () => {
  const page = randomUUID(),
    outside = randomUUID();
  const block = (type, owner, has_children = true, payload = {}) => ({
    object: 'block',
    id: randomUUID(),
    type,
    [type]: payload,
    has_children,
    parent: { type: 'block_id', block_id: owner },
  });
  const local = block('toggle', page);
  const leaf = block('paragraph', local.id, false);
  const boundaries = [
    block('child_page', page),
    block('child_database', page),
    block('synced_block', page, true, { synced_from: { type: 'block_id', block_id: outside } }),
  ];
  const tree = await readNoteBlocks(async (method, path) => {
    assert.equal(method, 'GET');
    const id = path.split('/')[1];
    if (id === page) return list([local, ...boundaries]);
    assert.equal(id, local.id);
    return list([leaf]);
  }, page);
  assert.deepEqual(tree[0].children, [leaf]);
  assert.deepEqual(tree.slice(1), boundaries);
  const moved = block('paragraph', outside, false);
  await assert.rejects(
    readNoteBlocks(async () => list([moved]), page),
    /owning parent/,
  );
  await assert.rejects(
    readNoteBlocks(async () => list([boundaries[0], boundaries[0]]), page),
    /Repeated block/,
  );
});
