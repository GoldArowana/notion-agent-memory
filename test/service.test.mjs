import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalHash, DefinitiveWriteError } from '../dist/domain/types.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const dataSourceId = randomUUID();
const date = '2026-01-01T00:00:00.000Z';

function snapshot(title = 'Initial') {
  return {
    source: {
      page_id: randomUUID(),
      data_source_id: dataSourceId,
      title,
      kind: 'note',
      scope: '',
      tags: [],
      source_url: '',
      status: 'active',
      last_edited_time: date,
      content_hash: canonicalHash(title),
      synced_at: date,
      raw_properties: {},
    },
    blocks: [],
    media_assets: [],
  };
}

function fixture(t, options = {}) {
  let store;
  const dir = mkdtempSync(join(tmpdir(), 'kb-service-'));
  const calls = { create: 0, update: 0, archive: 0, read: 0 };
  const page = snapshot();
  const id = page.source.page_id;
  const api = {
    async validateSchema() {},
    async getPage(key) {
      calls.read++;
      assert.equal(key, id);
      return structuredClone(page);
    },
    async createPage(fields) {
      calls.create++;
      page.source.title = fields.title;
      return { id };
    },
    async updatePage(key, fields) {
      calls.update++;
      assert.equal(key, id);
      page.source.title = fields.title ?? page.source.title;
      page.source.content_hash = canonicalHash(page.source.title);
      page.source.last_edited_time = '2026-01-01T01:00:00.000Z';
      return { id };
    },
    async archivePage(key) {
      calls.archive++;
      assert.equal(key, id);
      page.source.status = 'archived';
      return { id };
    },
  };
  function open() {
    if (store) store.close();
    store = new SqliteStore(join(dir, 'cache.sqlite'));
    return new KnowledgeService(store, api, { dataSourceId, enableWrites: true, ...options });
  }
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    service: open(),
    open,
    api,
    page,
    id,
    calls,
    seed: (snapshot) => store.upsertPage(snapshot),
  };
}

test('duplicate create, update and archive return their original results across reopens', async (t) => {
  const { service, open, id, calls, page } = fixture(t);
  const create = { title: 'Readable', operation_id: randomUUID(), tags: ['one', 'two'] };
  const [first, second] = await Promise.all([
    service.createPage(create),
    service.createPage(create),
  ]);
  assert.deepEqual(first, {
    action: 'create',
    operation_id: create.operation_id,
    page_id: id,
    cache_refreshed: true,
  });
  assert.deepEqual(second, first);
  const reopened = open();
  assert.deepEqual(
    await reopened.createPage({
      tags: create.tags,
      operation_id: create.operation_id.toUpperCase(),
      title: create.title,
    }),
    first,
  );
  await assert.rejects(
    reopened.createPage({ ...create, title: 'Different' }),
    /different request/i,
  );
  const update = {
    operation_id: randomUUID(),
    page_id: id.replaceAll('-', ''),
    title: 'Updated',
    expected_content_hash: page.source.content_hash.toUpperCase(),
  };
  const updated = await reopened.updatePage(update);
  assert.deepEqual(await reopened.updatePage({ ...update, page_id: id }), updated);
  assert.equal((await reopened.getPage(id)).source.title, 'Updated');
  const archive = {
    operation_id: randomUUID(),
    page_id: id,
    expected_last_edited_time: page.source.last_edited_time,
  };
  const archived = await reopened.archivePage(archive);
  assert.deepEqual(await open().archivePage(archive), archived);
  assert.deepEqual([calls.create, calls.update, calls.archive], [1, 1, 1]);
});

test('concurrent conflicting updates compare against fresh remote state; rejected requests stay failed', async (t) => {
  const { service, id, calls, page, open } = fixture(t);
  const first = {
    page_id: id,
    operation_id: randomUUID(),
    title: 'Accepted',
    expected_last_edited_time: date,
    expected_content_hash: page.source.content_hash,
  };
  const second = { ...first, operation_id: randomUUID(), title: 'Conflicting' };
  const [one, two] = await Promise.allSettled([
    service.updatePage(first),
    service.updatePage(second),
  ]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  assert.match(two.reason.message, /Conflict/);
  page.source.last_edited_time = date;
  await assert.rejects(open().updatePage(second), /Conflict/);
  assert.equal(calls.update, 1);
});

test('an ambiguous mutation or partial write remains pending after restart', async (t) => {
  const { service, api, calls, open } = fixture(t);
  api.createPage = async () => {
    calls.create++;
    throw new Error('socket closed after dispatch');
  };
  const input = { operation_id: randomUUID(), title: 'Unknown outcome' };
  await assert.rejects(service.createPage(input), /outcome is uncertain/);
  await assert.rejects(open().createPage(input), /pending/);
  assert.equal(calls.create, 1);
});

test('a definitively rejected remote mutation is never dispatched twice', async (t) => {
  const { service, api, open, calls } = fixture(t);
  const input = { operation_id: randomUUID(), title: 'Rejected' };
  api.createPage = async () => {
    calls.create++;
    throw new DefinitiveWriteError('invalid property');
  };
  await assert.rejects(service.createPage(input), /invalid property/);
  await assert.rejects(open().createPage(input), /invalid property/);
  assert.equal(calls.create, 1);
});

test('a post-write cache failure returns a committed result on every replay', async (t) => {
  const { service, api, calls, open } = fixture(t);
  const input = { operation_id: randomUUID(), title: 'Already remote' };
  api.getPage = async () => {
    throw new Error('temporary read outage');
  };
  const saved = await service.createPage(input);
  assert.equal(saved.cache_refreshed, false);
  assert.deepEqual(await open().createPage(input), saved);
  assert.equal(calls.create, 1);
});

test('service rejects writes when disabled, missing guards, empty updates, and foreign pages', async (t) => {
  const readOnly = fixture(t, { enableWrites: false });
  await assert.rejects(
    readOnly.service.createPage({ operation_id: randomUUID(), title: 'No' }),
    /disabled/,
  );
  assert.equal(readOnly.calls.create, 0);
  const { service, id, page, calls } = fixture(t);
  await assert.rejects(
    service.archivePage({ operation_id: randomUUID(), page_id: id }),
    /expected_/,
  );
  await assert.rejects(
    service.updatePage({
      operation_id: randomUUID(),
      page_id: id,
      expected_last_edited_time: date,
      blocks: [],
    }),
    /property or block/,
  );
  page.source.data_source_id = randomUUID();
  await assert.rejects(service.getPage(id), /outside/);
  await assert.rejects(
    service.updatePage({
      operation_id: randomUUID(),
      page_id: id,
      title: 'No',
      expected_last_edited_time: date,
    }),
    /outside/,
  );
  assert.equal(calls.update + calls.archive, 0);
});

test('page view emits readable Markdown tables and a nested outline in document order', async (t) => {
  const { service, page, id, calls } = fixture(t);
  function block(type, parent, position, rich_metadata, markdown_fragment) {
    return {
      block_id: randomUUID(),
      page_id: id,
      parent_block_id: parent,
      position,
      block_type: type,
      rich_metadata,
      markdown_fragment,
      plain_text: '',
      last_edited_time: date,
    };
  }
  const head = block('table', null, 0, { has_column_header: true, table_width: 2 }, '[table]');
  const body = block('table', null, 1, { has_column_header: false, table_width: 2 }, '[table]');
  const row = (parent, pos, a, b) =>
    block(
      'table_row',
      parent,
      pos,
      { cells: [a, b].map((text) => [{ type: 'text', text: { content: text } }]) },
      `| ${a} | ${b} |`,
    );
  page.blocks = [
    body,
    row(head.block_id, 1, 'x', 'y'),
    row(body.block_id, 0, '一', '二'),
    head,
    row(head.block_id, 0, 'A', 'B'),
  ];
  const view = await service.getPage(id);
  assert.deepEqual(
    view.outline.map((b) => b.depth),
    [0, 1, 1, 0, 1],
  );
  assert.equal(
    view.markdown,
    '# Initial\n\n| A | B |\n| --- | --- |\n| x | y |\n\n<!-- notion:attrs {"has_column_header":false} -->\n| | |\n| --- | --- |\n| 一 | 二 |',
  );
  assert.deepEqual(await service.getPage(id), view);
  assert.equal(calls.read, 1);
});

test('preflight network failure permits retrying the same UUID after connectivity returns', async (t) => {
  const { service, open, api, id, calls } = fixture(t);
  const request = {
    page_id: id,
    operation_id: randomUUID(),
    expected_last_edited_time: date,
    title: 'Now connected',
  };
  const read = api.getPage;
  api.getPage = async () => {
    throw new Error('preflight offline');
  };
  await assert.rejects(service.updatePage(request), /preflight offline/);
  assert.equal(calls.update, 0);
  api.getPage = read;
  assert.equal((await open().updatePage(request)).cache_refreshed, true);
  assert.equal(calls.update, 1);
});

test('reading a page refreshes expired hosted media only and propagates refresh failures', async (t) => {
  const { service, api, page, id, calls, seed } = fixture(t);
  const blockId = randomUUID();
  const signed = 'https://notion.invalid/file?token=old';
  page.blocks = [
    {
      block_id: blockId,
      page_id: id,
      parent_block_id: null,
      position: 0,
      block_type: 'image',
      plain_text: 'Diagram',
      markdown_fragment: '![Diagram](' + signed + ')',
      rich_metadata: {
        type: 'file',
        file: { url: signed, expiry_time: '2000-01-01T00:00:00.000Z' },
        caption: [{ type: 'text', text: { content: 'Diagram' } }],
      },
      last_edited_time: date,
    },
  ];
  page.media_assets = [
    {
      asset_id: blockId,
      block_id: blockId,
      page_id: id,
      modality: 'image',
      hosting_type: 'notion_hosted',
      original_url: signed,
      url_expires_at: '2000-01-01T00:00:00.000Z',
      persistent_uri: null,
      sha256: null,
      transcript_or_ocr: null,
      processing_status: 'pending',
    },
  ];
  seed(page);
  await assert.rejects(service.getPage(id), /expired media/);
  const read = api.getPage;
  api.getPage = async () => {
    throw new Error('refresh unavailable');
  };
  await assert.rejects(service.getPage(id), /refresh unavailable/);
  api.getPage = read;
  const next = 'https://notion.invalid/file?token=renewed';
  page.media_assets[0].original_url = next;
  page.media_assets[0].url_expires_at = '2099-01-01T00:00:00.000Z';
  page.blocks[0].markdown_fragment = '![Diagram](' + next + ')';
  page.blocks[0].rich_metadata.file = {
    url: next,
    expiry_time: page.media_assets[0].url_expires_at,
  };
  const [first, duplicate] = await Promise.all([service.getPage(id), service.getPage(id)]);
  assert.ok(first.body_markdown.includes(blockId));
  assert.equal(first.media_assets[0].original_url, next);
  assert.deepEqual(duplicate, first);
  assert.equal((await service.getPage(id)).media_assets[0].original_url, next);
  assert.equal(calls.read, 2);
});

test('a page edited while paginating is indexed again before the cursor advances', async (t) => {
  const { service, api, id, page } = fixture(t);
  api.listPages = async function* () {
    yield { id, last_edited_time: date };
    page.source.title = 'Changed during traversal';
    page.source.last_edited_time = '2026-01-01T00:01:00.000Z';
    yield { id, last_edited_time: page.source.last_edited_time };
  };
  const synced = await service.sync();
  assert.equal(synced.indexed, 1);
  assert.equal(synced.last_synced_edited_time, page.source.last_edited_time);
  assert.equal((await service.getPage(id)).source.title, 'Changed during traversal');
});

test('surgical append resolves heading boundaries and refuses foreign, hosted and read-only targets', async (t) => {
  const { service, id, api, page } = fixture(t);
  const node = (type, position, parent = null, meta = {}) => ({
    block_id: randomUUID(),
    page_id: id,
    parent_block_id: parent,
    position,
    block_type: type,
    plain_text: '',
    markdown_fragment: '',
    last_edited_time: date,
    rich_metadata: meta,
  });
  const heading = node('heading_2', 0);
  const next = node('heading_3', 1);
  const nested = node('paragraph', 2);
  const boundary = node('heading_1', 3);
  const toggle = node('heading_2', 4, null, { is_toggleable: true });
  const protectedMedia = node('video', 5);
  const readonly = node('column', 6);
  const descendant = node('paragraph', 0, readonly.block_id);
  const mentionContainer = node('toggle', 7, null, {
    rich_text: [{ type: 'mention', mention: { type: 'user', user: { id: randomUUID() } } }],
  });
  const underMention = node('paragraph', 0, mentionContainer.block_id);
  page.blocks = [
    heading,
    next,
    nested,
    boundary,
    toggle,
    protectedMedia,
    readonly,
    descendant,
    mentionContainer,
    underMention,
  ];
  const writes = [];
  api.appendSection = async (parent, markdown, position) => {
    writes.push({ parent, markdown, position });
    return { blocksInserted: 1, blocksDeleted: 0, blocksUnchanged: 0, blocksUpdated: 0 };
  };
  const append = (target_block_id) =>
    service.appendBlocks({
      page_id: id,
      target_block_id,
      operation_id: randomUUID(),
      expected_content_hash: page.source.content_hash,
      markdown: 'fragment',
    });
  const result = await append(heading.block_id);
  assert.equal(result.blocksInserted, 1);
  assert.deepEqual(writes[0], {
    parent: id,
    markdown: 'fragment',
    position: { after: nested.block_id },
  });
  await append(toggle.block_id);
  assert.deepEqual(writes[1], { parent: toggle.block_id, markdown: 'fragment', position: 'end' });
  await assert.rejects(append(descendant.block_id), /read-only/);
  await assert.rejects(append(mentionContainer.block_id), /read-only/);
  await assert.rejects(append(underMention.block_id), /read-only/);
  await assert.rejects(append(protectedMedia.block_id), /editable children/);
  await assert.rejects(append(randomUUID()), /outside/);
  assert.equal(writes.length, 2);
});

test('an unchanged remote body refreshes the local index from the guarded snapshot without a second fetch', async (t) => {
  const { service, id, api, page, calls } = fixture(t);
  api.updatePage = async (_id, _input, current) => {
    assert.equal(current.source.page_id, id);
    return {
      id,
      noChanges: true,
      telemetry: { blocksInserted: 0, blocksDeleted: 0, blocksUpdated: 0, blocksUnchanged: 0 },
    };
  };
  const input = {
    page_id: id,
    markdown: '',
    operation_id: randomUUID(),
    expected_content_hash: page.source.content_hash,
  };
  const saved = await service.updatePage(input);
  assert.equal(saved.cache_refreshed, true);
  assert.equal((await service.getPage(id)).source.page_id, id);
  assert.equal(calls.read, 1);
  assert.deepEqual(await service.updatePage(input), saved);
  assert.equal(calls.read, 1);
});
