import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { richPage, text } from './rich-notion-fixture.mjs';

const hosted = (caption) => ({
  type: 'file',
  file: {
    url: 'https://media.example.org/' + randomUUID() + '?signed=first',
    expiry_time: '2099-01-01T00:00:00Z',
  },
  caption: text(caption),
});
function mutation(view, args) {
  return {
    page_id: view.source.page_id,
    expected_content_hash: view.source.content_hash,
    operation_id: randomUUID(),
    ...args,
  };
}

test('editing one paragraph in the exported body patches only its ID among twenty blocks, including hosted assets', async (t) => {
  const r = richPage(t);
  const ids = Array.from({ length: 20 }, (_, i) => {
    if (i === 6) return r.add(r.pageId, 'image', hosted('screenshot'));
    if (i === 16) return r.add(r.pageId, 'video', hosted('walkthrough'));
    return r.add(r.pageId, 'paragraph', { rich_text: text('Paragraph number ' + i + '.') });
  });
  const service = r.open();
  const view = await service.getPage(r.pageId);
  // Refreshing a signed URL is independent of a user's edits to the body.
  for (const i of [6, 16]) {
    const block = r.blocks.get(ids[i]);
    block[block.type].file.url = block[block.type].file.url.replace('first', 'rotated');
  }
  const result = await service.updatePage(
    mutation(view, {
      markdown: view.body_markdown.replace('Paragraph number 12', 'Revised finding'),
    }),
  );
  assert.deepEqual(
    r.writes.map(({ method, path }) => [method, path]),
    [['PATCH', 'blocks/' + ids[12]]],
  );
  assert.equal(result.blocksUpdated, 1);
  assert.equal(result.blocksUnchanged, 19);
  assert.equal(result.blocksInserted, 0);
  assert.equal(result.blocksDeleted, 0);
  assert.deepEqual(r.children.get(r.pageId), ids);
  assert.equal(service.search({ query: 'Revised' })[0].block_id, ids[12]);

  const refreshed = await service.getPage(r.pageId);
  const caption = mutation(refreshed, {
    markdown: refreshed.body_markdown.replace('walkthrough', 'demonstration'),
  });
  await service.updatePage(caption);
  assert.equal(r.writes.length, 2);
  assert.equal(r.writes[1].path, 'blocks/' + ids[16]);
  assert.deepEqual(Object.keys(r.writes[1].body.video), ['caption']);
  assert.match(r.blocks.get(ids[16]).video.file.url, /signed=rotated/);
  assert.equal(service.search({ query: 'demonstration', modality: 'video' })[0].block_id, ids[16]);
});

test('a heading append inserts at the section boundary and commits the exact FTS block and breadcrumb', async (t) => {
  const r = richPage(t);
  const heading1 = r.add(r.pageId, 'heading_1', { rich_text: text('Architecture') });
  const heading2 = r.add(r.pageId, 'heading_2', { rich_text: text('Storage') });
  const existing = r.add(r.pageId, 'paragraph', { rich_text: text('Existing') });
  const next = r.add(r.pageId, 'heading_2', { rich_text: text('Network') });
  const service = r.open();
  const req = mutation(await service.getPage(r.pageId), {
    target_block_id: heading2,
    markdown: 'checkpointneedle',
  });
  const result = await service.appendBlocks(req);
  assert.equal(result.cache_refreshed, true);
  assert.deepEqual(
    r.writes.map(({ path }) => path),
    ['blocks/' + r.pageId + '/children'],
  );
  const hit = service.search({ query: 'checkpointneedle' })[0];
  assert.deepEqual(hit.heading_path, ['Architecture', 'Storage']);
  assert.deepEqual(r.children.get(r.pageId), [heading1, heading2, existing, hit.block_id, next]);
  assert.equal(hit.url.split('#')[1], hit.block_id.replaceAll('-', ''));
  const reopened = r.open();
  assert.deepEqual(await reopened.appendBlocks(req), result);
  assert.equal(r.writes.length, 1);
  assert.deepEqual(reopened.search({ query: 'checkpointneedle' }), [hit]);
});

test('large subtree appends respect sibling batch limits and preserve four Markdown list levels', async (t) => {
  const r = richPage(t);
  const toggle = r.add(r.pageId, 'toggle', { rich_text: text('Details') });
  const service = r.open();
  const paragraphs = Array.from({ length: 103 }, (_, i) => 'Entry number ' + i + '.');
  const nested = '- One\n  - Two\n    - Three\n      - deepforest';
  const req = mutation(await service.getPage(r.pageId), {
    target_block_id: toggle,
    markdown: [...paragraphs, nested].join('\n\n'),
  });
  const result = await service.appendBlocks(req);
  assert.equal(result.cache_refreshed, true);
  assert.equal(result.blocksInserted, 107);
  assert.ok(r.writes.filter(({ path }) => path === 'blocks/' + toggle + '/children').length >= 2);
  assert.equal(r.children.get(toggle).length, 104);
  let descendant = r.children.get(toggle).at(-1);
  for (let i = 0; i < 3; i++) {
    const next = r.children.get(descendant);
    assert.equal(next.length, 1);
    descendant = next[0];
  }
  assert.equal(service.search({ query: 'deepforest' })[0].block_id, descendant);
});

test('a partial multi-batch append stays pending across restarts without sending the first batch again', async (t) => {
  const r = richPage(t);
  const service = r.open();
  const req = mutation(await service.getPage(r.pageId), {
    markdown: Array.from({ length: 101 }, (_, i) => 'Chunk ' + i).join('\n\n'),
  });
  r.rejectWrite(2);
  await assert.rejects(service.appendBlocks(req), /uncertain|pending/i);
  assert.ok(r.children.get(r.pageId).length > 0 && r.children.get(r.pageId).length < 101);
  await assert.rejects(r.open().appendBlocks(req), /pending/i);
  assert.equal(r.writes.length, 2);
});

test('a failed FTS write rolls back block rows and keeps the remote append receipt replayable', async (t) => {
  const r = richPage(t);
  const toggle = r.add(r.pageId, 'toggle', { rich_text: text('Details') });
  const service = r.open();
  const req = mutation(await service.getPage(r.pageId), {
    target_block_id: toggle,
    markdown: 'rollbackneedle',
  });
  const db = new DatabaseSync(r.database);
  try {
    db.exec(
      "CREATE TRIGGER inject_index_failure BEFORE INSERT ON search_chunks WHEN NEW.content LIKE '%rollbackneedle%' BEGIN SELECT RAISE(ABORT,'test index unavailable'); END",
    );
    const receipt = await service.appendBlocks(req);
    assert.equal(receipt.cache_refreshed, false);
    assert.equal(r.children.get(toggle).length, 1);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM blocks WHERE parent_block_id=?').get(toggle).n,
      0,
    );
    assert.deepEqual(service.search({ query: 'rollbackneedle' }), []);
    db.exec('DROP TRIGGER inject_index_failure');
    assert.deepEqual(await service.appendBlocks(req), receipt);
    assert.equal(r.writes.length, 1);
  } finally {
    db.close();
  }
});

test('a rich Markdown body survives native creation and a second read/edit cycle with zero block mutations', async (t) => {
  const r = richPage(t);
  const service = r.open();
  const block = (type) => [...r.blocks.values()].find((item) => item.type === type);
  const long = 'x'.repeat(1999) + '🚀' + 'y'.repeat(80);
  const markdown = [
    '# Design',
    '**' + long + '**',
    '- one\n  - two\n    - three\n      - [x] four',
    '| Name | Value |\n| --- | --- |\n| Speed | $v$ |',
    '> [!NOTE] 💡\n> See [details](https://example.org/details).',
    '<details><summary>More</summary>\n\n  Nested text\n\n</details>',
    '$$\na=b+c\n$$',
    '~~~python\nprint(v)\n~~~\n:caption Example',
  ].join('\n\n');
  await service.updatePage(mutation(await service.getPage(r.pageId), { markdown }));
  const native = block('paragraph').paragraph.rich_text;
  assert.ok(native.length > 1);
  assert.equal(native.map((span) => span.text.content).join(''), long);
  for (const span of native) {
    assert.ok(span.annotations.bold);
    assert.ok(span.text.content.length <= 2000);
    assert.ok(span.text.content.isWellFormed());
  }
  assert.ok(block('to_do').to_do.checked);
  assert.equal(block('table').table.has_column_header, true);
  const row = [...r.blocks.values()].find(
    (item) => item.type === 'table_row' && item.table_row.cells[0][0].text.content === 'Speed',
  );
  assert.equal(row.table_row.cells[1][0].equation.expression, 'v');
  assert.equal(block('code').code.language, 'python');
  assert.equal(block('code').code.caption[0].text.content, 'Example');
  assert.equal(block('equation').equation.expression, 'a=b+c');
  assert.equal(block('callout').callout.icon.emoji, '💡');
  assert.ok(block('toggle').has_children);
  const view = await service.getPage(r.pageId);
  const beforeWrites = r.writes.length;
  const replay = await service.updatePage(mutation(view, { markdown: view.body_markdown }));
  assert.equal(replay.blocksUnchanged, r.blocks.size);
  assert.equal(r.writes.length, beforeWrites);
});
