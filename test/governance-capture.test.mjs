import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { plainSpans } from '../dist/notion/ast.js';
import { parseMarkdown } from '../dist/notion/markdown-codec.js';
import { draftText, findSimilarOrConflicts } from '../dist/service/governance.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { CaptureInputError, capturePageInput } from '../dist/service/quick-capture.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { rich, workspace } from './sync-notion-fixture.mjs';
import { restoreV5Schema } from './vector-migration-fixture.mjs';

test('one capture retains Markdown, native source bookmark, native media and literal caption', () => {
  const operation_id = randomUUID();
  const caption = 'Scan [page] **one**\nPrinted <br>';
  const input = {
    operation_id: operation_id.toUpperCase(),
    markdown: '# Field notes\n\nA result.',
    url: 'https://notes.test/path(a)',
    media_url: 'https://cdn.test/X.PDF#preview',
    caption,
    scope: 'work',
    tags: [' papers '],
  };
  const fields = capturePageInput(input);
  assert.equal(fields.operation_id, operation_id);
  assert.equal(fields.title, 'Field notes');
  assert.deepEqual(fields.tags, ['papers']);
  assert.equal(fields.scope, 'work');
  const nodes = parseMarkdown(fields.markdown);
  assert.deepEqual(
    nodes.map((n) => n.type),
    ['heading_1', 'paragraph', 'bookmark', 'pdf'],
  );
  assert.equal(nodes[2].url, input.url);
  assert.equal(nodes[3].hosting_type, 'external');
  assert.equal(nodes[3].url, 'https://cdn.test/X.PDF');
  assert.equal(plainSpans(nodes[3].caption), caption);
  assert.ok(draftText(fields).includes(caption));
  assert.ok(!draftText(fields).includes('cdn.test'));
  assert.deepEqual(capturePageInput({ ...input, operation_id }), fields);
});

test('URL-only, media-only, and title-only capture work; malformed payloads fail locally', () => {
  const operation_id = randomUUID();
  const clip = capturePageInput({ operation_id, url: 'https://article.test' });
  assert.equal(clip.title, 'article.test');
  assert.equal(parseMarkdown(clip.markdown)[0].type, 'bookmark');
  const video = capturePageInput({
    operation_id,
    media_url: 'https://cdn.test/item',
    modality: 'video',
    title: 'My talk',
  });
  const [native] = parseMarkdown(video.markdown);
  assert.equal(native.type, 'video');
  assert.equal(plainSpans(native.caption), 'My talk');
  assert.deepEqual(capturePageInput({ operation_id, title: ' title ' }), {
    operation_id,
    title: 'title',
  });
  for (const invalid of [
    {},
    { markdown: '  ' },
    { url: 'file:///etc' },
    { media_url: 'https://user:pass@media.test' },
    { media_url: 'https://x.test/download?X-Amz-Signature=sensitive' },
    { url: 'https://article.test', modality: 'image' },
    { markdown: '~~~js\nx' },
    { title: 'x', unknown: true },
  ]) {
    assert.throws(() => capturePageInput({ operation_id, ...invalid }), CaptureInputError);
  }
});

async function radar(t) {
  const w = workspace(t, { extras: 1 });
  const original = w.page('Retention plan');
  const overlap = w.page('Backups');
  const outside = w.page('Secondary backups', w.ids[1]);
  const unrelated = w.page('Recipe');
  const input = 'Daily backups remain online for 30 days.';
  const different = 'Daily backups remain online for 60 days.';
  const phrase = (page, text) => w.block(page, 'paragraph', { rich_text: rich(text) });
  const same = phrase(original, input);
  const alternative = phrase(overlap, different);
  phrase(overlap, 'Daily backups should not start automatically.');
  phrase(overlap, '京东云备份保留30天。');
  phrase(outside, input);
  phrase(unrelated, 'Raspberry pastry with powdered sugar.');
  const { service, store } = w.start();
  await service.sync();
  return {
    w,
    original,
    overlap,
    outside,
    unrelated,
    input,
    different,
    same,
    alternative,
    store,
    service,
  };
}

test('scoped governance uses actual indexed text and returns both quotes and their native locator', async (t) => {
  const f = await radar(t);
  const find = (input) => findSimilarOrConflicts(input, f.store, (q) => f.store.search(q));
  const matches = await find({ text: f.input, data_source_id: f.w.ids[0] });
  assert.equal(matches.length, 2);
  const [conflict, duplicate] = matches;
  assert.equal(conflict.signal, 'possible_conflict');
  assert.equal(conflict.block_id, f.alternative.id);
  assert.equal(conflict.evidence.draft_excerpt, f.input);
  assert.equal(conflict.evidence.matched_excerpt, f.different);
  assert.equal(duplicate.signal, 'possible_duplicate');
  assert.equal(duplicate.block_id, f.same.id);
  assert.equal(duplicate.semantic_similarity, null);
  assert.equal(duplicate.lexical_overlap, 1);
  for (const text of ['Daily backups should start automatically.', '京东云备份保留60天。']) {
    const [conditional] = await find({ text, data_source_id: f.w.ids[0] });
    assert.equal(conditional.signal, 'possible_conflict');
    assert.equal(conditional.evidence.draft_excerpt, text);
  }
  const existing = await find({ page_id: f.original.id, data_source_id: f.w.ids[0] });
  assert.ok(existing.every((x) => x.page_id !== f.original.id));
  assert.equal(existing[0].block_id, f.alternative.id);
  assert.deepEqual(await find({ text: 'utterly disjoint antonyms', limit: 1 }), []);
  await assert.rejects(find({ page_id: f.original.id, data_source_id: f.w.ids[1] }), /scope/);
  await assert.rejects(find({ page_id: f.original.id, text: 'also draft' }), /exactly one/);
});

test('semantic-only advisory matches honor cosine threshold and invalidate a changed subject', async (t) => {
  const f = await radar(t);
  const [candidate] = f.store.search({ query: 'raspberry' });
  const query = { text: 'Berries baked in a tart.' };
  const external = (cosine) => () => [{ ...candidate, retrieval: { cosine } }];
  assert.deepEqual(await findSimilarOrConflicts(query, f.store, external(0.81)), []);
  const [match] = await findSimilarOrConflicts(query, f.store, external(0.88));
  assert.equal(match.signal, 'overlap');
  assert.equal(match.semantic_similarity, 0.88);
  assert.equal(match.evidence.matched_excerpt, 'Raspberry pastry with powdered sugar.');
  const replaced = f.store.getPage(candidate.page_id);
  replaced.blocks[0].plain_text = 'This passage was replaced.';
  replaced.source.content_hash = 'a'.repeat(64);
  f.store.upsertPage(replaced);
  assert.deepEqual(await findSimilarOrConflicts(query, f.store, external(0.88)), []);
  await assert.rejects(
    findSimilarOrConflicts({ page_id: f.original.id }, f.store, async () => {
      f.store.commitSyncRead(f.original.id, f.store.pageRevision(f.original.id), null);
      return [];
    }),
    /changed during comparison/,
  );
});

test('pre-create radar sends zero writes until deliberate review; successful capture replays its receipt', async (t) => {
  const f = await radar(t);
  let sends = 0;
  const approved = f.store.getPage(f.original.id);
  approved.source.page_id = randomUUID();
  approved.blocks = [];
  const api = {
    async createPage() {
      sends++;
      return { id: approved.source.page_id };
    },
    async getPage() {
      return approved;
    },
    async validateSchema() {},
  };
  const writer = new KnowledgeService(f.store, api, {
    dataSourceId: f.w.ids[0],
    enableWrites: true,
  });
  const input = capturePageInput({
    operation_id: randomUUID(),
    title: 'Draft backup plan',
    markdown: f.input,
    media_url: 'https://cdn.test/plan.jpg',
  });
  const review = await writer.createPage({ ...input, dedup_check: true });
  assert.equal(review.created, false);
  assert.ok(review.similar_or_conflicts.some((m) => m.page_id === f.original.id));
  assert.equal(sends, 0);
  const [first, replay] = await Promise.all([writer.createPage(input), writer.createPage(input)]);
  assert.deepEqual(first, replay);
  assert.equal(first.page_id, approved.source.page_id);
  assert.equal(first.cache_refreshed, true);
  assert.equal(sends, 1);
});

test('v5 confirmed-but-unindexed create repairs a leased webhook target without losing its watermark', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-repair-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cache.sqlite');
  const source = randomUUID(),
    operation = randomUUID(),
    page = randomUUID();
  const now = '2026-04-02T00:00:00.000Z';
  const receipt = {
    operation_id: operation,
    page_id: page,
    action: 'create',
    cache_refreshed: false,
  };
  const seed = new SqliteStore(path);
  seed.bind(source);
  seed.close();
  const old = new DatabaseSync(path);
  try {
    restoreV5Schema(old);
    old.exec('PRAGMA user_version=5');
    old
      .prepare("INSERT INTO write_operations VALUES(?,?,'create',?,'completed',?,?,?)")
      .run(operation, 'hash', page, JSON.stringify(receipt), now, now);
  } finally {
    old.close();
  }
  const current = new SqliteStore(path);
  try {
    current.bind(source);
    const payload = { minimum_edited_time: now };
    current.jobs.enqueueEvent('fixture-event', [
      { job_type: 'sync_page', target_id: page, payload },
    ]);
    const active = current.jobs.claim(true);
    assert.equal(current.jobs.recoverWriteRepairs(), true);
    assert.equal(current.jobs.complete(active), true);
    const followup = current.jobs.claim(true);
    assert.equal(followup.target_id, page);
    assert.deepEqual(followup.payload, payload);
    assert.equal(current.jobs.complete(followup), true);
    assert.equal(current.jobs.recoverWriteRepairs(), true);
    assert.equal(current.jobs.claim(true), null);
    const replay = current.claimOperation(operation, 'hash', 'create', null);
    assert.deepEqual(JSON.parse(replay.operation.result_json), receipt);
  } finally {
    current.close();
  }
});
