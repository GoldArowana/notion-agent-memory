import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { enrichNotionCompanion } from '../dist/ai/notion-enrichment.js';
import { astFromBlocks, nativeBlock } from '../dist/notion/ast.js';
import { mapBlock } from '../dist/notion/block-mapper.js';
import { planReconciliation } from '../dist/notion/block-reconciler.js';
import { readPageTree } from '../dist/notion/page-tree.js';
import { CompanionJournal, companionSchema } from '../dist/storage/companion-journal.js';
import { UncertainWriteError } from '../dist/domain/types.js';

const spans = (value) => [{ type: 'text', text: { content: value } }];
const native = (type, payload) => ({
  id: randomUUID(),
  object: 'block',
  type,
  [type]: payload,
  has_children: false,
});
function fixture(t, modality = 'image') {
  const db = new DatabaseSync(':memory:');
  db.exec(companionSchema);
  t.after(() => db.close());
  const journal = new CompanionJournal(db),
    pageId = randomUUID();
  const origin = 'https://example.org/asset';
  const parent = native('toggle', { rich_text: spans('My documents') });
  const anchor = native(modality, { type: 'external', external: { url: origin }, caption: [] });
  const human = native('paragraph', { rich_text: spans('Written by a person') });
  const groups = new Map([
    [pageId, [parent]],
    [parent.id, [anchor, human]],
  ]);
  const asset = {
    page_id: pageId,
    block_id: anchor.id,
    modality,
    hosting_type: 'external',
    original_url: origin,
  };
  const result = {
    modality,
    provider_model: 'offline',
    summary: 'Initial diagram',
    full_text: 'STDOUT 120',
    extracted_tags: ['diagram'],
    structured_segments: [],
  };
  const calls = [];
  const api = {
    async getPage() {
      return {
        source: { status: 'active', page_id: pageId },
        media_assets: [asset],
        blocks: [
          ...groups.get(pageId).map((r, i) => mapBlock(r, pageId, null, i).block),
          ...groups.get(parent.id).map((r, i) => mapBlock(r, pageId, parent.id, i).block),
        ],
      };
    },
    async *listChildren(id) {
      yield* groups.get(id) ?? [];
    },
    async getBlock(id) {
      for (const [parentId, rows] of groups) {
        const row = rows.find((r) => r.id === id);
        if (row) return { ...row, parent: { type: 'block_id', block_id: parentId } };
      }
      throw new Error('Missing block');
    },
    async appendBlocks(id, items, at) {
      const children = groups.get(id) ?? [];
      groups.set(id, children);
      const rows = items.map((n) => ({ ...nativeBlock(n), id: randomUUID(), has_children: false }));
      const index = at === 'start' ? 0 : children.findIndex((r) => r.id === at.after) + 1;
      children.splice(index, 0, ...rows);
      calls.push({ type: 'append', id, count: rows.length });
      return rows.map((r) => r.id);
    },
    async patchBlock(id, patch) {
      const row = [...groups.values()].flat().find((r) => r.id === id);
      Object.assign(row, patch);
      calls.push({ type: 'patch', id });
    },
    async archiveBlock(id) {
      for (const rows of groups.values()) {
        const i = rows.findIndex((r) => r.id === id);
        if (i !== -1) rows.splice(i, 1);
      }
      calls.push({ type: 'archive', id });
    },
  };
  return {
    db,
    journal,
    api,
    asset,
    result,
    groups,
    anchor,
    parent,
    human,
    calls,
    enrich: (extraction = result) =>
      enrichNotionCompanion(journal, api, asset, extraction, () => true),
  };
}

test('nested native companion updates the same callout, preserves unmarked children, and rejects edited generated text', async (t) => {
  const w = fixture(t);
  assert.equal(await w.enrich(), true);
  const [media, toggle, human] = w.groups.get(w.parent.id);
  assert.equal(media.id, w.anchor.id);
  assert.equal(human.id, w.human.id);
  assert.equal(toggle.type, 'toggle');
  const rows = w.groups.get(toggle.id);
  const [callout, ocr] = rows;
  assert.equal(callout.type, 'callout');
  assert.equal(ocr.paragraph.rich_text[1].text.content, 'STDOUT 120');
  const personal = native('paragraph', { rich_text: spans('Reference this manually') });
  rows.push(personal);
  w.calls.length = 0;
  assert.equal(await w.enrich(), false);
  assert.deepEqual(w.calls, []);
  assert.equal(await w.enrich({ ...w.result, summary: 'Updated diagram' }), true);
  assert.deepEqual(w.calls, [{ type: 'patch', id: callout.id }]);
  assert.equal(rows.at(-1), personal);
  ocr.paragraph.rich_text[1].text.content = 'My manual correction';
  w.calls.length = 0;
  await assert.rejects(w.enrich({ ...w.result, summary: 'New summary' }), /edited/);
  assert.deepEqual(w.calls, []);
});

test('companion is an opaque protected reference; its contents never enter another media pipeline', async (t) => {
  const w = fixture(t);
  await w.enrich();
  const [, toggle] = w.groups.get(w.parent.id);
  toggle.has_children = true;
  w.parent.has_children = true;
  const visited = [];
  const tree = await readPageTree(w.asset.page_id, 'hash', async function* (id) {
    visited.push(id);
    yield* w.groups.get(id) ?? [];
  });
  assert.ok(!visited.includes(toggle.id));
  assert.deepEqual(
    tree.media.map((m) => m.block_id),
    [w.anchor.id],
  );
  const ast = astFromBlocks(tree.blocks);
  assert.equal(ast[0].children[1].type, 'readonly');
  const edited = structuredClone(ast);
  edited[0].children.splice(1, 1);
  assert.throws(() => planReconciliation(w.asset.page_id, ast, edited), /protected/);
  assert.deepEqual(planReconciliation(w.asset.page_id, ast, ast).mutations, []);
});

test('lost append response and temporarily stale page never create a second root; a visible marker recovers the pending intent', async (t) => {
  const w = fixture(t);
  const send = w.api.appendBlocks;
  w.api.appendBlocks = async (...args) => {
    await send(...args);
    throw new UncertainWriteError('lost acknowledgement');
  };
  await assert.rejects(w.enrich(), /acknowledgement/);
  w.api.appendBlocks = send;
  const rows = w.groups.get(w.parent.id),
    [toggle] = rows.splice(1, 1);
  await assert.rejects(w.enrich(), /already recorded/);
  assert.equal(w.calls.length, 1);
  rows.splice(1, 0, toggle);
  assert.equal(await w.enrich(), true);
  assert.equal(w.groups.get(w.parent.id).filter((r) => r.type === 'toggle').length, 1);
  assert.equal(await w.enrich(), false);
});

test('concurrent enrichment, current binding and visible media identity are checked before writes', async (t) => {
  const w = fixture(t);
  let resume, entered;
  const hold = new Promise((resolve) => {
    resume = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const get = w.api.getPage;
  w.api.getPage = async () => {
    entered();
    await hold;
    return get();
  };
  let current = true;
  const task = enrichNotionCompanion(w.journal, w.api, w.asset, w.result, () => current);
  await started;
  await assert.rejects(w.enrich(), /Another worker/);
  current = false;
  resume();
  await assert.rejects(task, /changed/);
  assert.deepEqual(w.calls, []);
  w.api.getPage = async () => ({
    ...(await get()),
    media_assets: [{ ...w.asset, original_url: 'https://example.org/new-file' }],
  });
  await assert.rejects(w.enrich(), /replaced/);
  assert.deepEqual(w.calls, []);
});

test('audio chapters and PDF pages are native labeled bullets', async (t) => {
  // A second binding of an MP4 can use the audio extraction already cached by SHA.
  const a = fixture(t, 'video');
  await a.enrich({
    ...a.result,
    modality: 'audio',
    structured_segments: [
      { start_ms: 135000, end_ms: 173000, text: 'Budget review', speaker: 'Kim' },
    ],
  });
  const chapter = a.groups
    .get(a.groups.get(a.parent.id)[1].id)
    .find((r) => r.type === 'bulleted_list_item');
  assert.equal(chapter.bulleted_list_item.rich_text[0].text.content, '[02:15] ');
  assert.match(chapter.bulleted_list_item.rich_text[1].text.content, /Kim.*Budget review/);
  const p = fixture(t, 'pdf');
  await p.enrich({ ...p.result, structured_segments: [{ page_number: 1, text: 'An exhibit' }] });
  const pg = p.groups
    .get(p.groups.get(p.parent.id)[1].id)
    .find((r) => r.type === 'bulleted_list_item');
  assert.equal(pg.bulleted_list_item.rich_text[0].text.content, 'Page 1\n');
});

test('another database connection and a restarted worker respect existing append intents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-companion-')),
    path = join(dir, 'journal.sqlite');
  const db1 = new DatabaseSync(path);
  let db2;
  try {
    db1.exec(companionSchema);
    db2 = new DatabaseSync(path);
    const a = new CompanionJournal(db1),
      b = new CompanionJournal(db2);
    const id = randomUUID();
    assert.ok(a.lock(id, 'owner-1'));
    assert.equal(b.lock(id, 'owner-2'), false);
    a.begin(id, ['root']);
    a.unlock(id, 'owner-1');
    db2.close();
    db2 = new DatabaseSync(path);
    const next = new CompanionJournal(db2);
    assert.ok(next.lock(id, 'owner-2'));
    assert.throws(() => next.begin(id, ['root']), /already recorded/);
    const visible = randomUUID();
    next.observe(id, 'root', visible);
    assert.throws(() => a.observe(id, 'root', randomUUID()), /different recorded/);
  } finally {
    db2?.close();
    db1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a section moved between list and patch is never modified at its new location', async (t) => {
  const w = fixture(t);
  await w.enrich();
  w.calls.length = 0;
  const read = w.api.getBlock;
  w.api.getBlock = async (id) => ({
    ...(await read(id)),
    parent: { type: 'block_id', block_id: randomUUID() },
  });
  await assert.rejects(w.enrich({ ...w.result, summary: 'Updated' }), /changed or moved/);
  assert.deepEqual(w.calls, []);
});
