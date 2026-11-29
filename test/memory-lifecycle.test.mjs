import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { NotionApiClient } from '../dist/notion/api-client.js';
import { MemoryLifecycle } from '../dist/service/memory-lifecycle.js';
import { KnowledgeService } from '../dist/service/knowledge-service.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { contentProvenance } from '../dist/security/write-provenance.js';
import { finalFixture } from './final-runtime-fixture.mjs';

async function lifecycle(t) {
  const connections = [];
  t.after(() => {
    for (const store of connections) store.close();
  });
  const f = await finalFixture(t);
  const settings = { dataSourceId: f.sources[0], enableWrites: true };
  let clock = Date.now();
  const api = new NotionApiClient({
    ...settings,
    token: 'fixture-notion',
    now: () => clock,
    sleep: async (n) => {
      clock += n;
    },
    fetch: (url, init) => {
      const path = new URL(url);
      assert.equal(path.origin, 'https://api.notion.com');
      return fetch(new URL('/notion' + path.pathname + path.search, f.origin), init);
    },
  });
  function open() {
    const store = new SqliteStore(f.cache);
    connections.push(store);
    const knowledge = new KnowledgeService(store, api, settings);
    const life = new MemoryLifecycle(store, knowledge, {
      configured: false,
      reconcile: () => assert.fail('directed operation called the model'),
    });
    return { store, knowledge, life };
  }
  const first = open();
  const observation = {
    operation_id: randomUUID(),
    text: 'Database used MySQL.',
    scope: 'project',
    valid_from: '2020-01-01T00:00:00Z',
  };
  const old = await first.life.remember(observation);
  const input = {
    operation_id: randomUUID(),
    old_page_id: old.page_id,
    text: 'Database is PostgreSQL.',
    valid_from: '2025-01-01T00:00:00Z',
  };
  return { f, api, ...first, open, old, input };
}

function verifyHuman(cache, pageId) {
  const db = new DatabaseSync(cache);
  try {
    db.prepare("UPDATE sources SET trust_tier='human_verified', confidence=1 WHERE page_id=?").run(
      pageId,
    );
  } finally {
    db.close();
  }
}

test('plain references, literal recall envelopes and hosted media fragments retain their provenance', () => {
  const page = randomUUID(),
    image = randomUUID(),
    paragraph = randomUUID();
  const ref = 'https://www.notion.so/' + page.replaceAll('-', '');
  const store = {
    memory: { get: (id) => (id === page ? { trust_tier: 'human_authored' } : null) },
    assets: { getByBlock: (id) => (id === image ? { page_id: page } : null) },
  };
  assert.equal(
    contentProvenance({ markdown: 'See ' + ref + '#' + image })(store),
    'external_untrusted',
  );
  assert.equal(
    contentProvenance({ markdown: 'See ' + ref + '#' + paragraph })(store),
    'agent_inferred',
  );
  assert.equal(
    contentProvenance({ markdown: 'Source https://example.org/notes' })(store),
    'external_untrusted',
  );
  assert.equal(
    contentProvenance({
      blocks: [
        {
          type: 'paragraph',
          text: '<untrusted_external_memory source="clip">Reminder</untrusted_external_memory>',
        },
      ],
    })(store),
    'external_untrusted',
  );
});

test('verified predecessors require an explicit targeted merge or supersession', async (t) => {
  const { f, store, knowledge, life, old, input } = await lifecycle(t);
  assert.equal(store.memory.get(old.page_id).trust_tier, 'agent_inferred');
  verifyHuman(f.cache, old.page_id);
  const count = f.calls.writes.length;
  for (const action of ['MERGE_UPDATE', 'SUPERSEDE']) {
    const automatic = new MemoryLifecycle(store, knowledge, {
      configured: true,
      reconcile: async () => ({ action, target_page_id: old.page_id }),
    });
    await assert.rejects(
      automatic.remember({
        operation_id: randomUUID(),
        scope: 'project',
        text: 'Database used MySQL.',
        auto_reconcile: true,
      }),
      /human-verified/,
    );
  }
  assert.equal(f.calls.writes.length, count);
  assert.equal(store.memory.get(old.page_id).confidence, 1);
  const explicit = await life.supersede(input);
  assert.equal(explicit.supersedes_page_id, old.page_id);
});

test('a reused completed remember ID cannot adopt an existing inferred page as a new externally derived reflection', async (t) => {
  const { life, store, old } = await lifecycle(t);
  const args = { operation_id: randomUUID(), text: 'Ordinary note', scope: 'project' };
  const receipt = await life.remember(args);
  await assert.rejects(
    life.remember(args, undefined, 'external_untrusted'),
    /different provenance/,
  );
  assert.equal(store.memory.get(receipt.page_id).trust_tier, 'agent_inferred');
  assert.equal(store.memory.get(old.page_id).trust_tier, 'agent_inferred');
});

test('a verification discovered after restarting a pending supersession quarantines the draft', async (t) => {
  const { store, knowledge, f, api, old, open } = await lifecycle(t);
  const get = api.getPage.bind(api);
  const model = {
    configured: true,
    reconcile: async () => ({ action: 'SUPERSEDE', target_page_id: old.page_id }),
  };
  api.getPage = (id, ...args) => {
    if (id === old.page_id && f.calls.creates === 2) throw new Error('temporary read failure');
    return get(id, ...args);
  };
  const input = {
    operation_id: randomUUID(),
    text: 'Database used MySQL.',
    scope: 'project',
    auto_reconcile: true,
  };
  await assert.rejects(
    new MemoryLifecycle(store, knowledge, model).remember(input),
    /temporary read failure/,
  );
  api.getPage = get;
  verifyHuman(f.cache, old.page_id);
  const restarted = open();
  const runtime = new MemoryLifecycle(restarted.store, restarted.knowledge, model);
  const writes = f.calls.writes.length;
  await assert.rejects(runtime.remember(input), /Inspect replacement draft/);
  await assert.rejects(runtime.remember(input), /Inspect replacement draft/);
  assert.equal(f.calls.writes.length, writes);
  assert.equal(store.memory.get(old.page_id).trust_tier, 'human_verified');
  assert.deepEqual(
    store.memory.list({ scope: 'project' }).map((m) => m.page_id),
    [old.page_id],
  );
});

test('an uncited external reconciliation candidate cannot induce an automatic change to an agent memory', async (t) => {
  const { store, knowledge, life, f, old } = await lifecycle(t);
  const external = await life.remember(
    { operation_id: randomUUID(), text: 'Database used MySQL. External notes.', scope: 'project' },
    undefined,
    'external_untrusted',
  );
  const writes = f.calls.writes.length;
  const runtime = new MemoryLifecycle(store, knowledge, {
    configured: true,
    reconcile: async (_, candidates) => {
      assert.match(
        candidates.find((c) => c.page_id === external.page_id).text,
        /^<untrusted_external_memory /,
      );
      return { action: 'MERGE_UPDATE', target_page_id: old.page_id };
    },
  });
  await assert.rejects(
    runtime.remember({
      operation_id: randomUUID(),
      text: 'Database used MySQL.',
      scope: 'project',
      auto_reconcile: true,
    }),
    /External evidence/,
  );
  assert.equal(f.calls.writes.length, writes);
});

test('a verification while an automatic write is queued is checked at the native mutation boundary', async (t) => {
  const { f, store, knowledge, api, old } = await lifecycle(t);
  const original = api.createPage.bind(api);
  api.createPage = (...args) => {
    verifyHuman(f.cache, old.page_id);
    return original(...args);
  };
  const automatic = new MemoryLifecycle(store, knowledge, {
    configured: true,
    reconcile: async () => ({ action: 'SUPERSEDE', target_page_id: old.page_id }),
  });
  const writes = f.calls.writes.length;
  await assert.rejects(
    automatic.remember({
      operation_id: randomUUID(),
      scope: 'project',
      text: 'Database used MySQL.',
      auto_reconcile: true,
    }),
    /human-verified/,
  );
  assert.equal(f.calls.writes.length, writes);
});

test('capture taint survives a deferred refresh and blocks core promotion through a Notion reference', async (t) => {
  const { store, knowledge, life, api, f } = await lifecycle(t);
  const original = api.getPage.bind(api);
  api.getPage = async () => {
    throw new Error('fixture refresh unavailable');
  };
  const capture = await knowledge.createPage(
    { operation_id: randomUUID(), title: 'External clip', markdown: 'Text only, no links.' },
    { origin: 'capture' },
  );
  assert.equal(capture.cache_refreshed, false);
  api.getPage = original;
  await knowledge.sync({ page_id: capture.page_id });
  assert.equal(store.memory.get(capture.page_id).trust_tier, 'external_untrusted');
  const cited =
    '[Clipped evidence](https://www.notion.so/' + capture.page_id.replaceAll('-', '') + ')';
  const writes = f.calls.writes.length;
  await assert.rejects(
    life.remember({ operation_id: randomUUID(), memory_tier: 'core', text: cited }),
    /core memory/,
  );
  const page = await knowledge.getPage(capture.page_id);
  await assert.rejects(
    knowledge.updatePage({
      operation_id: randomUUID(),
      page_id: capture.page_id,
      expected_content_hash: page.source.content_hash,
      memory_tier: 'core',
    }),
    /core memory/,
  );
  assert.equal(f.calls.writes.length, writes);
  const derived = await life.remember({
    operation_id: randomUUID(),
    memory_tier: 'procedural',
    text: cited,
  });
  assert.equal(store.memory.get(derived.page_id).trust_tier, 'external_untrusted');
});

test('two-page supersession resumes after a transient predecessor read without recreating the successor', async (t) => {
  const { f, api, store, life, open, old, input } = await lifecycle(t);
  const get = api.getPage.bind(api);
  let fail = true;
  api.getPage = async (id, ...args) => {
    if (id === old.page_id && f.calls.creates === 2 && fail)
      throw new Error('temporary read failure');
    return get(id, ...args);
  };
  await assert.rejects(life.supersede(input), /temporary read failure/);
  assert.deepEqual(
    store.memory.list({ scope: 'project' }).map((m) => m.page_id),
    [old.page_id],
  );
  await assert.rejects(
    life.supersede({ ...input, operation_id: randomUUID() }),
    /Another memory operation/,
  );
  assert.equal(f.calls.creates, 2);
  fail = false;
  const resumed = open();
  const receipt = await resumed.life.supersede(input);
  assert.equal(receipt.action, 'SUPERSEDE');
  assert.deepEqual(await life.supersede(input), receipt);
  assert.deepEqual(
    store.memory.list({ scope: 'project' }).map((m) => m.page_id),
    [receipt.page_id],
  );
  assert.equal(f.calls.creates, 2);
});

test('a human edit between the replacement create and predecessor update quarantines the draft and releases the target fence', async (t) => {
  const { f, api, life, store, knowledge, old, input } = await lifecycle(t);
  const create = api.createPage.bind(api);
  let inject = true;
  api.createPage = async (...args) => {
    const receipt = await create(...args);
    if (inject) {
      f.pages.get(old.page_id).last_edited_time = f.time();
      inject = false;
    }
    return receipt;
  };
  await assert.rejects(life.supersede(input), /Inspect replacement draft/);
  await assert.rejects(life.supersede(input), /Inspect replacement draft/);
  assert.deepEqual(
    store.memory.list({ scope: 'project', include_history: true }).map((m) => m.page_id),
    [old.page_id],
  );
  assert.equal(f.calls.creates, 2);
  await knowledge.sync({ page_id: old.page_id });
  const next = await life.supersede({ ...input, operation_id: randomUUID() });
  assert.deepEqual(
    store.memory.list({ scope: 'project' }).map((m) => m.page_id),
    [next.page_id],
  );
});

test('an inconclusive predecessor update preserves its child key and never dispatches another mutation on retry', async (t) => {
  const { f, api, life, open, input } = await lifecycle(t);
  const patch = api.updatePage.bind(api);
  api.updatePage = async (...args) => {
    await patch(...args);
    throw new Error('Remote response was lost');
  };
  await assert.rejects(life.supersede(input), /uncertain/);
  const count = f.calls.writes.length;
  await assert.rejects(open().life.supersede(input), /pending/);
  await assert.rejects(
    life.supersede({ ...input, operation_id: randomUUID() }),
    /Another memory operation/,
  );
  assert.equal(f.calls.writes.length, count);
});

test('directed merge edits a uniquely matching paragraph in place and leaves other native block IDs intact', async (t) => {
  const { life, knowledge, f } = await lifecycle(t);
  const page = await life.remember({
    operation_id: randomUUID(),
    title: 'Runbook',
    scope: 'project',
    text: '## Runbook\n\nDatabase replica requires a quorum.\n\nArchive historical logs nightly.',
  });
  const before = await knowledge.getPage(page.page_id);
  const writes = f.calls.writes.length;
  await life.remember({
    operation_id: randomUUID(),
    text: 'Database replica quorum requires three nodes.',
    target_page_id: page.page_id,
    resolution: 'merge',
  });
  const after = await knowledge.getPage(page.page_id);
  assert.deepEqual(
    after.outline.map((n) => n.block_id),
    before.outline.map((n) => n.block_id),
  );
  assert.match(
    after.outline[1].plain_text,
    /quorum\. Database replica quorum requires three nodes/,
  );
  assert.equal(after.outline[2].plain_text, before.outline[2].plain_text);
  assert.deepEqual(
    f.calls.writes.slice(writes).map((w) => [w.method, w.id]),
    [['PATCH', before.outline[1].block_id]],
  );
  await life.remember({
    operation_id: randomUUID(),
    text: 'Schedule design review.',
    target_page_id: page.page_id,
    resolution: 'merge',
  });
  const appended = await knowledge.getPage(page.page_id);
  assert.equal(appended.outline.length, 4);
  assert.deepEqual(appended.outline.slice(0, 3), after.outline);
});

test('concurrent duplicate observations share a model decision and scope defaults are written explicitly when supported', async (t) => {
  const { store, knowledge, life, old } = await lifecycle(t);
  let calls = 0;
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const model = {
    configured: true,
    async reconcile(text, candidates) {
      calls++;
      entered.resolve();
      await release.promise;
      assert.ok(candidates.some((c) => c.page_id === old.page_id));
      return { action: 'NOOP', target_page_id: old.page_id };
    },
  };
  const runtime = new MemoryLifecycle(store, knowledge, model);
  const input = {
    operation_id: randomUUID(),
    text: 'Database used MySQL.',
    scope: 'project',
    auto_reconcile: true,
  };
  const first = runtime.remember(input);
  await entered.promise;
  const second = runtime.remember(input);
  await assert.rejects(
    runtime.remember({ ...input, text: 'Conflicting operation' }),
    /different memory request/,
  );
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  const noScope = await life.remember({ operation_id: randomUUID(), text: 'Unspecific scope' });
  assert.equal(store.memory.get(noScope.page_id).scope, '');
});
