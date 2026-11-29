import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { MemoryLifecycle } from '../dist/service/memory-lifecycle.js';
import { ProspectiveMemory } from '../dist/service/prospective-memory.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { finalFixture } from './final-runtime-fixture.mjs';

const offline = {
  embeddingModel: null,
  embeddingDimensions: null,
  embed: () => assert.fail('unexpected encoder'),
};

async function fixtures(t, provider = offline) {
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
  });
  const f = await finalFixture(t);
  const settings = { dataSourceId: f.sources[0], enableWrites: true };
  let fetchTime = Date.now();
  const api = new NotionApiClient({
    ...settings,
    token: 'fixture-notion',
    now: () => fetchTime,
    sleep: async (ms) => {
      fetchTime += ms;
    },
    fetch: (url, init) => {
      const target = new URL(url);
      assert.equal(target.origin, 'https://api.notion.com');
      return fetch(new URL('/notion' + target.pathname + target.search, f.origin), init);
    },
  });
  const clock = { ms: Date.now() + 10_000 };
  function open(encoder = provider, cache = f.cache) {
    const store = new SqliteStore(cache);
    handles.push(store);
    const service = new KnowledgeService(store, api, settings);
    const lifecycle = new MemoryLifecycle(store, service, {
      configured: false,
      reconcile: assert.fail,
    });
    const reminders = new ProspectiveMemory(
      store,
      lifecycle,
      encoder,
      true,
      () => new Date(clock.ms),
    );
    return { store, service, lifecycle, reminders };
  }
  const first = open();
  const db = new DatabaseSync(f.cache);
  handles.push(db);
  return { ...first, f, clock, open, db };
}

const semantic = () => ({
  operation_id: randomUUID(),
  trigger_kind: 'semantic_context',
  scope: 'ops',
  condition_text: 'When modifying gateway auth, check rack identity config',
  action_payload: { message: 'Check rack identity' },
});
const context = { scope: 'ops', context_query: 'modifying gateway auth' };
async function fire(service, when = context, bytes) {
  return (await service.prepare(when))(bytes);
}

test('native callout arms once, BM25 fires an inert action once after a scoped current query fits, including across connections', async (t) => {
  const { reminders, open, store, f, db } = await fixtures(t);
  const rule = semantic();
  const first = await reminders.arm(rule);
  const { reminders: second } = open();
  assert.deepEqual(await second.arm(rule), first);
  assert.equal(f.calls.creates, 1);
  assert.ok(
    store
      .getPage(first.control_page_id)
      .blocks.some((b) => b.block_type === 'callout' && b.plain_text.includes('Trash')),
  );
  await assert.rejects(reminders.arm({ ...rule, max_fires: 9 }), /different reminder/);
  for (const input of [
    { scope: 'ops' },
    { ...context, scope: 'elsewhere' },
    { context_query: context.context_query },
    { ...context, include_history: true },
    { ...context, as_of_iso: '2020-01-01T00:00:00Z' },
    { ...context, context_query: 'summer holiday calendar' },
  ])
    assert.deepEqual(await fire(reminders, input), []);
  assert.deepEqual(await fire(reminders, context, 4), []);
  assert.equal(db.prepare('SELECT fired_count FROM prospective_memories').get().fired_count, 0);
  const delivery = await reminders.prepare(context);
  assert.throws(
    () =>
      store.retrieval.withSnapshot(() => {
        assert.equal(delivery().length, 1);
        throw new Error('response serialization failed');
      }, 'write'),
    /response serialization failed/,
  );
  assert.equal(db.prepare('SELECT fired_count FROM prospective_memories').get().fired_count, 0);
  const results = await Promise.all([fire(reminders), fire(second)]);
  const alerts = results.flat();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].matched_by, 'lexical');
  assert.deepEqual(alerts[0].action_payload, rule.action_payload);
  assert.equal(alerts[0].fired_count, 1);
  assert.equal(alerts[0].status, 'fired');
  assert.deepEqual(await fire(second), []);
});

test('reserved controls stay hidden across an interrupted arm; a second cache recognizes their native callout without importing a firing rule', async (t) => {
  const { reminders, lifecycle, store, clock, open, f } = await fixtures(t);
  const rule = {
    ...semantic(),
    action_payload: { text: 'Review notes: **🔑**\n### next', value: [2, null] },
  };
  let control;
  const interrupted = new ProspectiveMemory(
    store,
    {
      async remember(...args) {
        control = (await lifecycle.remember(...args)).page_id;
        throw new Error('client interrupted after Notion confirmation');
      },
    },
    offline,
    true,
    () => new Date(clock.ms),
  );
  await assert.rejects(interrupted.arm(rule), /interrupted/);
  assert.ok(control);
  assert.equal(store.memory.list({ scope: 'ops', page_ids: [control] }).length, 0);
  await assert.rejects(reminders.arm({ ...rule, max_fires: 2 }), /different reminder/);
  assert.deepEqual(await fire(reminders), []);
  const observer = open(offline, f.cache + '.peer');
  await observer.service.sync({ page_id: control });
  assert.ok(observer.store.getPage(control));
  assert.equal(observer.store.memory.list({ scope: 'ops', page_ids: [control] }).length, 0);
  assert.deepEqual(await fire(observer.reminders), []);
  const completed = await reminders.arm(rule);
  assert.equal(completed.control_page_id, control);
  assert.equal(f.calls.creates, 1);
  assert.deepEqual((await fire(reminders))[0].action_payload, rule.action_payload);
});

test('time window, finite and recurring limits, trash dismissal and eligibility recheck at delivery', async (t) => {
  const { f, clock, service, reminders, db } = await fixtures(t);
  const after = clock.ms + 5000;
  const input = {
    operation_id: randomUUID(),
    scope: 'ops',
    trigger_kind: 'time_window',
    trigger_after_iso: new Date(after).toISOString(),
    max_fires: 2,
    action_payload: 'Review the ledger',
  };
  const first = await reminders.arm(input);
  assert.deepEqual(await fire(reminders), []);
  const ready = await reminders.prepare(context);
  clock.ms = after;
  assert.equal(ready()[0].status, 'armed');
  assert.equal((await fire(reminders))[0].status, 'fired');
  assert.deepEqual(await fire(reminders), []);
  const recurring = await reminders.arm({ ...input, operation_id: randomUUID(), max_fires: 0 });
  for (let i = 0; i < 3; i++) assert.equal((await fire(reminders))[0].fired_count, i + 1);
  const delayed = await reminders.prepare(context);
  f.pages.get(recurring.control_page_id).in_trash = true;
  await service.sync({ page_id: recurring.control_page_id });
  assert.deepEqual(delayed(), []);
  assert.equal(
    db
      .prepare('SELECT status FROM prospective_memories WHERE trigger_id=?')
      .get(recurring.trigger_id).status,
    'dismissed',
  );
  assert.equal(
    db
      .prepare('SELECT fired_count FROM prospective_memories WHERE trigger_id=?')
      .get(first.trigger_id).fired_count,
    2,
  );
});

test('semantic vectors are normalized, fenced to the provider profile and optional during outages', async (t) => {
  let calls = 0;
  const provider = {
    embeddingModel: 'local',
    embeddingDimensions: 2,
    embeddingProfile: 'profile-a',
    embed: async () => {
      calls++;
      return [[3, 4]];
    },
  };
  const { reminders, open, db } = await fixtures(t, provider);
  const rule = { ...semantic(), max_fires: 0 };
  await reminders.arm(rule);
  const row = db.prepare('SELECT condition_embedding_f32 FROM prospective_memories').get();
  const blob = Buffer.from(row.condition_embedding_f32);
  assert.ok(
    Math.abs(blob.readFloatLE(0) - 0.6) < 1e-6 && Math.abs(blob.readFloatLE(4) - 0.8) < 1e-6,
  );
  const unrelated = { scope: 'ops', context_query: 'twilight book collection' };
  assert.equal((await fire(reminders, unrelated))[0].matched_by, 'cosine');
  const wrong = open({ ...provider, embeddingProfile: 'profile-b' }).reminders;
  assert.deepEqual(await fire(wrong, unrelated), []);
  assert.equal(calls, 2);
  const unavailable = open({
    ...provider,
    embed: async () => {
      throw new Error('offline');
    },
  }).reminders;
  assert.equal((await fire(unavailable))[0].matched_by, 'lexical');
  assert.deepEqual(await fire(unavailable, unrelated), []);
  db.prepare('UPDATE prospective_memories SET condition_embedding_f32=zeroblob(8)').run();
  assert.deepEqual(await fire(reminders, unrelated), []);
  assert.equal((await fire(reminders))[0].matched_by, 'lexical');
});

test('timed rules with context require both the deadline and a match; removing the native control block cancels immediately', async (t) => {
  const { reminders, clock, db } = await fixtures(t);
  const due = clock.ms + 5000;
  const rule = await reminders.arm({
    ...semantic(),
    trigger_kind: 'time_window',
    trigger_after_iso: new Date(due).toISOString(),
    max_fires: 2,
  });
  assert.deepEqual(await fire(reminders), []);
  clock.ms = due;
  assert.deepEqual(await fire(reminders, { ...context, context_query: 'coastal holiday' }), []);
  const [hit] = await fire(reminders);
  assert.equal(hit.matched_by, 'lexical');
  assert.equal(hit.fired_count, 1);
  // This is the first write made by sync when the native block moves to another page.
  db.prepare('DELETE FROM blocks WHERE page_id=?').run(rule.control_page_id);
  assert.deepEqual(await fire(reminders), []);
  assert.equal(
    db.prepare('SELECT status FROM prospective_memories WHERE trigger_id=?').get(rule.trigger_id)
      .status,
    'dismissed',
  );
});

test('untrusted anchors cannot arm, and loss of trust between matching and delivery dismisses rules', async (t) => {
  const { reminders, lifecycle, db, f } = await fixtures(t);
  const anchor = await lifecycle.remember({
    operation_id: randomUUID(),
    scope: 'ops',
    text: 'Owner approved procedure',
    resolution: 'create',
  });
  const rule = { ...semantic(), page_id: anchor.page_id };
  const first = await reminders.arm(rule);
  const prepared = await reminders.prepare(context);
  db.prepare("UPDATE sources SET trust_tier='external_untrusted' WHERE page_id=?").run(
    anchor.page_id,
  );
  assert.deepEqual(prepared(), []);
  assert.equal(
    db.prepare('SELECT status FROM prospective_memories WHERE trigger_id=?').get(first.trigger_id)
      .status,
    'dismissed',
  );
  const n = f.calls.creates;
  await assert.rejects(reminders.arm({ ...rule, operation_id: randomUUID() }), /trusted/);
  assert.equal(f.calls.creates, n);
});
