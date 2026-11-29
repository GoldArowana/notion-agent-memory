import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { finalFixture, rich } from './final-runtime-fixture.mjs';

const properties = {
  Tier: 'select',
  Status: 'select',
  Confidence: 'number',
  Importance: 'number',
  'Occurred At': 'date',
  'Valid From': 'date',
  'Valid Until': 'date',
  'Superseded By': 'relation',
};
const operation = (input) => ({ operation_id: randomUUID(), ...input });
const ids = (rows) => [...new Set(rows.map((hit) => hit.page_id))];

async function rest(f, app, name, body, token = f.token) {
  const response = await fetch(app.base + '/api/v1/memory/' + name, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : null };
}

function inspect(f, sql, ...params) {
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

test('equally relevant low-importance episodes diverge after recall while pinned core memories retain activation', async (t) => {
  const f = await finalFixture(t, { properties });
  const create = (edition, tier) => {
    const page = f.page('Calibration checklist');
    page.properties.Tier = { type: 'select', select: { name: tier } };
    page.properties.Importance = { type: 'number', number: 0.15 };
    page.properties['Occurred At'] = { type: 'date', date: { start: '2019-01-01T00:00:00Z' } };
    page.properties['Valid From'] = { type: 'date', date: { start: '2019-01-01T00:00:00Z' } };
    f.append(page, {
      type: 'paragraph',
      paragraph: { rich_text: rich('Calibration checklist for ' + edition + '.') },
    });
    return page.id;
  };
  const first = create('EditionAmber', 'episodic'),
    second = create('EditionAzure', 'episodic'),
    core = create('EditionIvory', 'core');
  const app = await f.launch({ models: false });
  await app.call('kb_sync');
  const args = { query: 'Calibration checklist', tiers: ['episodic'], reinforce: false };
  const baseline = (await app.call('memory_recall', args)).hits;
  assert.deepEqual(ids(baseline).sort(), [first, second].sort());
  assert.equal(baseline[0].relevance, baseline[1].relevance);
  assert.equal(baseline[0].activation, baseline[1].activation);
  const marker = baseline[1].page_id === first ? 'EditionAmber' : 'EditionAzure',
    target = baseline[1].page_id;
  for (let i = 0; i < 3; i++) {
    const result = await app.call('memory_recall', { query: marker, tiers: ['episodic'] });
    assert.deepEqual(ids(result.hits), [target]);
  }
  await app.stop();
  const reopened = await f.launch({ models: false });
  const stronger = (await reopened.call('memory_recall', args)).hits;
  assert.equal(stronger[0].page_id, target);
  assert.ok(stronger[0].activation > stronger[1].activation);
  assert.equal(stronger[0].memory.access_count, 3);
  assert.equal(stronger[1].memory.access_count, 0);
  const coreQuery = { query: 'Calibration checklist', tiers: ['core'], reinforce: false };
  const early = (
    await reopened.call('memory_recall', { ...coreQuery, as_of_iso: '2020-01-01T00:00:00Z' })
  ).hits;
  const late = (await reopened.call('memory_recall', coreQuery)).hits;
  assert.deepEqual(ids(late), [core]);
  assert.equal(late[0].activation, early[0].activation);
  assert.equal(f.calls.writes.length, 0);
});

test('memory HTTP and stdio agree on temporal recall, source properties, access counters and authentication', async (t) => {
  const f = await finalFixture(t, { properties });
  const app = await f.launch({ http: true, models: false });
  for (const [name, input] of [
    ['bootstrap', {}],
    ['recall', { query: 'Database' }],
    ['remember', operation({ text: 'hidden' })],
  ]) {
    for (const token of ['', randomUUID()])
      assert.equal((await rest(f, app, name, input, token)).status, 401);
  }
  const catalog = (await app.rpc('tools/list')).result.tools.map((tool) => tool.name);
  assert.equal(catalog.filter((name) => name.startsWith('kb_')).length, 16);
  assert.deepEqual(catalog.filter((name) => name.startsWith('memory_')).sort(), [
    'memory_arm_trigger',
    'memory_bootstrap',
    'memory_consolidate',
    'memory_expand',
    'memory_recall',
    'memory_remember',
    'memory_supersede',
  ]);
  const base = {
    scope: 'platform',
    memory_tier: 'semantic',
    epistemic_status: 'fact',
    importance: 0.85,
    confidence: 0.9,
  };
  const mysql = operation({
    ...base,
    title: 'Database engine',
    text: 'The production Database uses MySQL.',
    valid_from: '2022-03-01T00:00:00Z',
    occurred_at: '2022-03-01T00:00:00Z',
    resolution: 'create',
  });
  const first = await rest(f, app, 'remember', mysql);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const oldId = first.body.page_id;
  assert.equal(first.body.action, 'ADD');
  assert.deepEqual((await rest(f, app, 'remember', mysql)).body, first.body);
  assert.equal(f.calls.creates, 1);
  assert.equal(
    (await rest(f, app, 'remember', { ...mysql, text: 'Different payload.' })).status,
    409,
  );
  assert.equal(f.pages.get(oldId).properties.Tier.select.name.toLowerCase(), 'semantic');
  assert.equal(f.pages.get(oldId).properties.Importance.number, 0.85);
  const replace = operation({
    ...base,
    old_page_id: oldId,
    title: 'Database engine',
    text: 'The production Database has migrated to PostgreSQL.',
    valid_from: '2024-03-01T00:00:00Z',
    occurred_at: '2024-03-01T00:00:00Z',
  });
  const replacement = await app.call('memory_supersede', replace);
  const newId = replacement.page_id;
  assert.notEqual(oldId, newId);
  assert.equal(replacement.action, 'SUPERSEDE');
  assert.equal(f.pages.get(oldId).properties.Status.select.name.toLowerCase(), 'superseded');
  assert.equal(
    Date.parse(f.pages.get(oldId).properties['Valid Until'].date.start),
    Date.parse(replace.valid_from),
  );
  assert.ok(
    [...f.blocks.values()].some(
      (b) =>
        b.parent.page_id === newId &&
        b.type === 'callout' &&
        JSON.stringify(b.callout).includes(oldId),
    ),
  );
  const recall = { query: 'Database', scope: 'platform', tiers: ['semantic'], reinforce: false };
  assert.deepEqual(ids((await rest(f, app, 'recall', recall)).body.hits), [newId]);
  assert.deepEqual(
    ids((await app.call('memory_recall', { ...recall, as_of_iso: '2023-05-01T00:00:00Z' })).hits),
    [oldId],
  );
  const history = await app.call('memory_recall', { ...recall, include_superseded: true });
  assert.deepEqual(ids(history.hits).sort(), [newId, oldId].sort());
  assert.ok(
    history.lineage.some(
      (edge) =>
        edge.from_page_id === newId && edge.to_page_id === oldId && edge.edge_type === 'supersedes',
    ),
  );
  assert.deepEqual((await app.call('memory_recall', { ...recall, scope: 'outside' })).hits, []);
  assert.deepEqual((await app.call('memory_recall', { ...recall, tiers: ['episodic'] })).hits, []);
  const writesBefore = f.calls.writes.length;
  const counter = () =>
    inspect(f, 'SELECT access_count,last_accessed_at FROM sources WHERE page_id=?', newId)[0];
  const before = counter().access_count;
  const reinforced = (await rest(f, app, 'recall', { ...recall, reinforce: true })).body;
  assert.deepEqual(ids(reinforced.hits), [newId]);
  const until = Date.now() + 5000;
  while (counter().access_count === before && Date.now() < until) await delay(15);
  assert.equal(counter().access_count, before + 1);
  assert.ok(Number.isFinite(Date.parse(counter().last_accessed_at)));
  assert.equal(f.calls.writes.length, writesBefore);
  assert.deepEqual(
    (await app.call('kb_search', { query: 'MySQL', mode: 'lexical' }))
      .map((hit) => hit.page_id)
      .includes(oldId),
    true,
  );
  await app.stop();
  const readOnly = await f.launch({ http: true, writes: false, models: false });
  assert.equal((await rest(f, readOnly, 'remember', mysql)).status, 403);
  await assert.rejects(
    readOnly.call('memory_consolidate', {
      scope: 'platform',
      dry_run: false,
      operation_id: randomUUID(),
    }),
    /disabled/i,
  );
  assert.deepEqual(ids((await rest(f, readOnly, 'recall', recall)).body.hits), [newId]);
  await readOnly.stop();
  const reopened = await f.launch({ models: false });
  assert.deepEqual(await reopened.call('memory_supersede', replace), replacement);
  assert.deepEqual(ids((await reopened.call('memory_recall', recall)).hits), [newId]);
  assert.equal(f.calls.writes.length, writesBefore);
});

test('automatic reconciliation takes validated NOOP, MERGE and SUPERSEDE decisions and replays without additional model or Notion writes', async (t) => {
  let action = 'NOOP',
    target;
  const f = await finalFixture(t, {
    properties,
    memoryChat(body) {
      assert.equal(body.response_format.json_schema.name, 'memory_reconciliation');
      assert.equal(body.response_format.json_schema.strict, true);
      const input = JSON.parse(body.messages.find((message) => message.role === 'user').content);
      assert.ok(input.candidates.some((row) => row.page_id === target));
      assert.doesNotMatch(JSON.stringify(input), /RestrictedFixtureText/);
      return { action, target_page_id: target };
    },
  });
  const app = await f.launch({ models: false, memory: true });
  const privateNote = f.page('Database routing', f.sources[0], 'private');
  f.append(privateNote, {
    type: 'paragraph',
    paragraph: { rich_text: rich('Database routing uses MySQL. RestrictedFixtureText.') },
  });
  await app.call('kb_sync');
  const base = {
    scope: 'services',
    memory_tier: 'semantic',
    epistemic_status: 'fact',
    title: 'Database routing',
  };
  const created = await app.call(
    'memory_remember',
    operation({ ...base, resolution: 'create', text: 'Database routing uses MySQL.' }),
  );
  target = created.page_id;
  const original = [...f.blocks.values()].find(
    (b) => b.parent.page_id === target && b.type === 'paragraph',
  );
  assert.ok(original);
  const observe = (text) => operation({ ...base, text, auto_reconcile: true });
  const noop = observe('Database routing uses MySQL.');
  const writes = f.calls.writes.length;
  const seen = await app.call('memory_remember', noop);
  assert.equal(seen.action, 'NOOP');
  assert.equal(seen.page_id, target);
  assert.equal(f.calls.writes.length, writes);
  action = 'MERGE_UPDATE';
  const merge = observe('Database routing uses MySQL with a read replica for reports.');
  const merged = await app.call('memory_remember', merge);
  assert.equal(merged.action, 'MERGE_UPDATE');
  assert.equal(merged.page_id, target);
  assert.equal(f.calls.creates, 1);
  assert.equal(f.blocks.get(original.id).in_trash ?? false, false);
  assert.match((await app.call('kb_get_page', { page_id: target })).body_markdown, /read replica/i);
  action = 'SUPERSEDE';
  const replace = observe('Database routing now uses PostgreSQL instead of MySQL.');
  const replaced = await app.call('memory_remember', replace);
  assert.equal(replaced.action, 'SUPERSEDE');
  assert.notEqual(replaced.page_id, target);
  assert.equal(f.calls.creates, 2);
  assert.equal(f.calls.chats.length, 3);
  const writesAfter = f.calls.writes.length;
  await app.stop();
  const fresh = await f.launch({ models: false, memory: true });
  for (const [args, result] of [
    [noop, seen],
    [merge, merged],
    [replace, replaced],
  ])
    assert.deepEqual(await fresh.call('memory_remember', args), result);
  assert.equal(f.calls.chats.length, 3);
  assert.equal(f.calls.writes.length, writesAfter);
});

test('an auto decision cannot supersede a human edit made while the model was considering the previous belief', async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let old;
  const f = await finalFixture(t, {
    properties,
    async memoryChat(body) {
      const { candidates } = JSON.parse(
        body.messages.find((message) => message.role === 'user').content,
      );
      assert.ok(candidates.some((c) => c.page_id === old));
      entered.resolve();
      await release.promise;
      return { action: 'SUPERSEDE', target_page_id: old };
    },
  });
  const app = await f.launch({ http: true, models: false, memory: true });
  const input = {
    scope: 'routing',
    title: 'Routing database',
    memory_tier: 'semantic',
    text: 'Routing database uses MySQL.',
  };
  old = (await app.call('memory_remember', operation({ ...input, resolution: 'create' }))).page_id;
  const pending = app.call(
    'memory_remember',
    operation({ ...input, text: 'Routing database switches to PostgreSQL.', auto_reconcile: true }),
  );
  const checked = assert.rejects(pending, /changed|stale|retry/i);
  const controller = new AbortController();
  try {
    await Promise.race([
      entered.promise,
      delay(5000, undefined, { signal: controller.signal }).then(() =>
        assert.fail('model was not called'),
      ),
    ]);
    controller.abort();
    const block = [...f.blocks.values()].find(
      (b) => b.parent.page_id === old && b.type === 'paragraph',
    );
    block.paragraph.rich_text = rich('New human decision: routing uses a service registry.');
    block.last_edited_time = f.pages.get(old).last_edited_time = f.time();
    await app.call('kb_sync', { page_id: old });
  } finally {
    controller.abort();
    release.resolve();
  }
  await checked;
  assert.equal(f.calls.creates, 1);
  assert.equal(f.pages.get(old).properties.Status.select.name.toLowerCase(), 'fact');
  assert.match((await app.call('kb_get_page', { page_id: old })).body_markdown, /service registry/);
});

test('session bootstrap stays in scope and consolidation preserves the exact speech interval and diagram citation through restart', async (t) => {
  const f = await finalFixture(t, {
    properties,
    memoryChat(body) {
      assert.equal(body.response_format.json_schema.name, 'memory_consolidation');
      const { evidence } = JSON.parse(
        body.messages.find((message) => message.role === 'user').content,
      );
      const audio = evidence.find(
        (row) =>
          row.text.includes('rollback checklist') && /transcript|audio/i.test(row.chunk_kind),
      );
      const image = evidence.find(
        (row) => row.text.includes('Turbopump') && /image/i.test(row.chunk_kind),
      );
      if (!audio || !image) return { proposal: null };
      return {
        proposal: {
          title: 'Release verification',
          text: 'Publish the rollback checklist and check the turbopump diagram before releasing.',
          memory_tier: 'procedural',
          evidence_ids: [audio.id, image.id],
        },
      };
    },
  });
  const privatePage = f.page('Confidential team policy', f.sources[1], 'private');
  privatePage.properties.Tier = { type: 'select', select: { name: 'core' } };
  f.append(privatePage, {
    type: 'paragraph',
    paragraph: { rich_text: rich('Never disclose PrivateFixtureMarker.') },
  });
  const app = await f.launch({
    models: false,
    vision: true,
    memory: true,
    speech: true,
    extras: true,
  });
  await app.call('kb_sync');
  const scope = 'release';
  await app.call(
    'memory_remember',
    operation({
      scope,
      title: 'Release language',
      text: 'Use Mandarin when writing release instructions.',
      memory_tier: 'core',
      epistemic_status: 'preference',
      resolution: 'create',
    }),
  );
  const context = await app.call('memory_bootstrap', { scope, max_tokens: 512 });
  assert.ok(context.tokens_used > 0 && context.tokens_used <= 512);
  assert.match(context.context, /Mandarin/);
  assert.doesNotMatch(context.context, /PrivateFixtureMarker/);
  const tiny = await app.call('memory_bootstrap', { scope, max_tokens: 8 });
  assert.ok(tiny.tokens_used <= 8);
  assert.ok(Buffer.byteLength(tiny.context) <= 80, 'a small budget bounds actual output text');
  const observed = [];
  for (const [title, text, modality, path] of [
    ['Release meeting', 'Record of the release meeting.', 'audio', 'meeting'],
    ['Release diagram', 'The inspection diagram.', 'image', 'chart'],
  ]) {
    const episode = await app.call(
      'memory_remember',
      operation({
        scope,
        title,
        text,
        memory_tier: 'episodic',
        epistemic_status: 'episode',
        occurred_at: '2026-01-01T01:00:00Z',
        resolution: 'create',
        media_url: 'https://media.invalid/' + path,
        modality,
      }),
    );
    const native = [...f.blocks.values()].find(
      (b) => b.type === modality && b.parent.page_id === episode.page_id,
    );
    assert.ok(native);
    await app.call('kb_mirror_assets', { page_id: episode.page_id });
    const analysis = await app.call('kb_analyze_assets', { asset_id: native.id });
    assert.equal(analysis.assetsAnalyzed, 1, JSON.stringify(analysis));
    observed.push({ page_id: episode.page_id, block_id: native.id });
  }
  assert.equal(f.calls.asr, 1);
  assert.equal(f.calls.vision, 1);
  const recall = await app.call('memory_recall', {
    scope,
    tiers: ['episodic'],
    query: 'rollback checklist',
    reinforce: false,
  });
  assert.ok(
    recall.hits.some(
      (hit) =>
        hit.block_id === observed[0].block_id && hit.start_ms === 134000 && hit.end_ms === 167000,
    ),
  );
  const count = f.calls.writes.length;
  const preview = await app.call('memory_consolidate', { scope, dry_run: true });
  assert.equal(f.calls.writes.length, count);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.proposals.length, 1);
  function verifyEvidence(proposal) {
    for (const source of observed) {
      const citation = proposal.evidence.find(
        (e) => e.page_id === source.page_id && e.block_id === source.block_id,
      );
      assert.ok(citation);
      assert.equal(citation.asset_id, source.block_id);
      assert.ok(citation.chunk_id);
      assert.equal(new URL(citation.url).hash, '#' + source.block_id.replaceAll('-', ''));
      if (source === observed[0])
        assert.deepEqual([citation.start_ms, citation.end_ms], [134000, 167000]);
    }
  }
  verifyEvidence(preview.proposals[0]);
  const commit = operation({ scope, dry_run: false });
  const result = await app.call('memory_consolidate', commit);
  assert.equal(result.page_ids.length, 1);
  verifyEvidence(result.proposals[0]);
  const [summary] = result.page_ids;
  const body = (await app.call('kb_get_page', { page_id: summary })).body_markdown;
  for (const episode of observed)
    assert.ok(body.replaceAll('-', '').includes(episode.block_id.replaceAll('-', '')), body);
  const links = inspect(
    f,
    "SELECT to_page_id FROM knowledge_edges WHERE from_page_id=? AND edge_type='derived_from_episode'",
    summary,
  );
  assert.deepEqual(
    links.map((row) => row.to_page_id).sort(),
    observed.map((e) => e.page_id).sort(),
  );
  const writesAfter = f.calls.writes.length,
    chatsAfter = f.calls.chats.length;
  await app.stop();
  const reopened = await f.launch({ http: true, models: false, memory: true });
  assert.deepEqual(await reopened.call('memory_consolidate', commit), result);
  assert.equal(f.calls.writes.length, writesAfter);
  assert.equal(f.calls.chats.length, chatsAfter);
  assert.deepEqual(
    (await reopened.call('memory_consolidate', { scope, dry_run: true })).proposals,
    [],
  );
  const all = await rest(f, reopened, 'bootstrap', { max_tokens: 512 });
  assert.equal(all.status, 200);
  assert.doesNotMatch(all.body.context, /PrivateFixtureMarker/);
});
