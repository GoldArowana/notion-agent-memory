import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const dataSourceId = randomUUID();
const firstEdit = '2026-01-04T09:10:00.000Z';
const nextEdit = '2026-01-04T09:11:00.000Z';

function richText(content) {
  return [{ type: 'text', text: { content, link: null }, plain_text: content, href: null }];
}

function page(title, edited = firstEdit) {
  const id = randomUUID();
  return {
    object: 'page',
    id,
    url: 'https://www.notion.so/' + id.replaceAll('-', ''),
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    last_edited_time: edited,
    in_trash: false,
    properties: { Name: { id: 'title', type: 'title', title: richText(title) } },
  };
}

function notion(t) {
  const pages = new Map();
  const children = new Map();
  const queries = [];
  const writes = [];
  let failQueryPage = false;
  let failAppend = false;
  const folder = mkdtempSync(join(tmpdir(), 'notion-kb-'));
  let store;
  t.after(() => {
    store?.close();
    rmSync(folder, { recursive: true, force: true });
  });

  function addPage(title, edited) {
    const item = page(title, edited);
    pages.set(item.id, item);
    return item;
  }

  function block(parent, type, data, hasChildren = false) {
    const item = {
      id: randomUUID(),
      object: 'block',
      type,
      has_children: hasChildren,
      last_edited_time: firstEdit,
      [type]: data,
    };
    const siblings = children.get(parent.id) ?? [];
    siblings.push(item);
    children.set(parent.id, siblings);
    return item;
  }

  const fetch = async (url, init) => {
    const path = new URL(url).pathname.slice('/v1/'.length);
    const body = init.body ? JSON.parse(init.body) : {};
    if (path === 'data_sources/' + dataSourceId)
      return Response.json({
        object: 'data_source',
        id: dataSourceId,
        properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
      });
    if (path === 'data_sources/' + dataSourceId + '/query') {
      queries.push(body);
      if (body.start_cursor && failQueryPage) return new Response(null, { status: 503 });
      const since = body.filter?.last_edited_time?.on_or_after;
      const eligible = Array.from(pages.values())
        .filter((p) => !p.in_trash && (!since || p.last_edited_time >= since))
        .sort((a, b) => a.last_edited_time.localeCompare(b.last_edited_time));
      const offset = Number(body.start_cursor ?? 0);
      const next = offset + 1 < eligible.length ? String(offset + 1) : null;
      return Response.json({
        object: 'list',
        results: eligible.slice(offset, offset + 1),
        has_more: next !== null,
        next_cursor: next,
      });
    }
    const [, id] = path.split('/');
    if (init.method === 'PATCH') {
      writes.push(path);
      if (path.endsWith('/children') && failAppend) return new Response(null, { status: 400 });
      if (body.properties?.Name)
        pages.get(id).properties.Name = { id: 'title', type: 'title', ...body.properties.Name };
      return Response.json({ id });
    }
    if (path.startsWith('pages/') && pages.has(id)) return Response.json(pages.get(id));
    if (path.startsWith('blocks/') && path.endsWith('/children'))
      return Response.json({
        object: 'list',
        results: children.get(id) ?? [],
        has_more: false,
        next_cursor: null,
      });
    throw Error('Unexpected test request ' + init.method + ' ' + path);
  };

  function open() {
    store?.close();
    store = new SqliteStore(join(folder, 'knowledge.sqlite'));
    let clock = Date.parse(nextEdit);
    const api = new NotionApiClient({
      token: 'test',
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
    open,
    addPage,
    block,
    queries,
    writes,
    failQueryPage: (value) => {
      failQueryPage = value;
    },
    failAppend: () => {
      failAppend = true;
    },
  };
}

test('after reopening the cache the overlap discovers a late page and a targeted refresh finds a content-only edit', async (t) => {
  const remote = notion(t);
  const edited = remote.addPage('Interview');
  const group = remote.block(edited, 'toggle', { rich_text: richText('Recordings') }, true);
  const clip = remote.block(group, 'audio', {
    type: 'external',
    external: { url: 'https://example.org/interview.ogg' },
    caption: richText('oldcaption'),
  });
  await remote.open().sync();
  clip.audio.caption = richText('同声传译 audiocaption');
  const late = remote.addPage('Late arrival');
  const paragraph = remote.block(late, 'paragraph', { rich_text: richText('latearrival') });

  const service = remote.open();
  const sync = await service.sync();
  assert.equal(sync.mode, 'incremental');
  assert.equal(sync.indexed, 2);
  assert.equal(sync.last_synced_edited_time, firstEdit);
  assert.equal(
    remote.queries.at(-1).filter.last_edited_time.on_or_after,
    new Date(Date.parse(firstEdit) - 60_000).toISOString(),
  );
  assert.equal(sync.pagesUpdated, 1);
  assert.equal(sync.pagesSkippedUnchanged, 1);
  // The listing still reports the same metadata for this content-only change.
  // A page event (or an explicit page_id) bypasses metadata-based skipping.
  assert.equal(service.search({ query: 'audiocaption' }).length, 0);
  const targeted = await service.sync({ page_id: edited.id });
  assert.equal(targeted.pagesUpdated, 1);
  const [found] = service.search({ query: 'audiocaption', modality: 'audio' });
  assert.equal(found.block_id, clip.id);
  assert.equal(found.page_id, edited.id);
  assert.equal(
    found.url,
    'https://www.notion.so/' + edited.id.replaceAll('-', '') + '#' + clip.id.replaceAll('-', ''),
  );
  assert.equal(service.search({ query: 'oldcaption' }).length, 0);
  assert.equal(service.search({ query: 'latearrival' })[0].block_id, paragraph.id);
  const outline = await service.getPage(edited.id);
  assert.equal(outline.media_assets[0].block_id, clip.id);
  assert.equal(outline.outline.find((b) => b.block_id === clip.id).parent_block_id, group.id);
});

test('a truncated full scan preserves an unseen page and the previous watermark until a complete retry', async (t) => {
  const remote = notion(t);
  const changed = remote.addPage('First');
  const missing = remote.addPage('Removed');
  const visible = remote.addPage('Last');
  remote.block(missing, 'paragraph', { rich_text: richText('archivedneedle') });
  let service = remote.open();
  await service.sync();
  changed.last_edited_time = nextEdit;
  visible.last_edited_time = nextEdit;
  missing.in_trash = true;
  remote.failQueryPage(true);
  await assert.rejects(service.sync({ force_full: true }));
  service = remote.open();
  assert.equal(service.status().last_synced_edited_time, firstEdit);
  assert.equal(service.search({ query: 'archivedneedle' })[0].page_id, missing.id);

  remote.failQueryPage(false);
  const sync = await service.sync({ force_full: true });
  assert.equal(sync.last_synced_edited_time, nextEdit);
  assert.equal(sync.archived, 1);
  assert.equal(service.search({ query: 'archivedneedle' }).length, 0);
  await assert.rejects(service.getPage(missing.id), /archived|accessible/);
});

test('a partial native update stays pending across restart and cannot append twice', async (t) => {
  const remote = notion(t);
  const item = remote.addPage('Original');
  const service = remote.open();
  const input = {
    operation_id: randomUUID(),
    page_id: item.id,
    expected_last_edited_time: firstEdit,
    title: 'Changed first',
    blocks: [{ type: 'paragraph', text: 'Append second' }],
  };
  remote.failAppend();
  await assert.rejects(service.updatePage(input), /uncertain|pending/i);
  assert.equal(item.properties.Name.title[0].text.content, 'Changed first');
  assert.deepEqual(remote.writes, ['pages/' + item.id, 'blocks/' + item.id + '/children']);
  const reopened = remote.open();
  await assert.rejects(reopened.updatePage(input), /pending/i);
  assert.equal(remote.writes.length, 2);
});
