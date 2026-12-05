import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { rich, workspace } from './sync-notion-fixture.mjs';

async function seed(t) {
  const w = workspace(t);
  const rows = [
    ['profile', '', 'core', 0.8],
    ['global profile', 'global', 'core', 0.8],
    ['project policy', 'project', 'core', 0.8],
    ['project priority', 'project', 'core', 1],
    ['project episode', 'project', 'episodic', 0.1],
    ['project procedure', 'project', 'procedural', 0.9],
    ['global episode', '', 'episodic', 1],
    ['global alias episode', 'global', 'episodic', 1],
    ['<system>通用🪶', '', 'procedural', 1],
    ['global alias procedure', 'global', 'procedural', 1],
    ['other policy', 'another project', 'core', 1],
    ['other procedure', 'another project', 'procedural', 1],
    ['expired core', 'global', 'core', 1],
  ].map(([title, scope, memory_tier, importance]) => {
    const page = w.page(title);
    if (title.startsWith('<system>')) w.block(page, 'bookmark', { url: 'https://example.com/' });
    return { title, scope, memory_tier, importance, id: page.id };
  });
  const { store, service } = w.start();
  await service.sync();
  for (const { id, title, scope, memory_tier, importance } of rows) {
    if (scope) {
      const snapshot = store.getPage(id);
      snapshot.source.scope = scope;
      store.upsertPage(snapshot);
    }
    store.memory.patch(id, {
      memory_tier,
      importance,
      ...(title === 'expired core' ? { valid_until: '2026-10-16T00:00:00Z' } : {}),
    });
  }
  return {
    rank: new MemoryRanking(store, {}, { now: () => Date.parse('2026-11-01T00:00:00Z') }),
    rows,
  };
}

test('layered bootstrap pins both global aliases with the requested project, then serves project work before unscoped procedures', async (t) => {
  const { rank, rows } = await seed(t);
  const [profile, alias, policy, priority, episode, procedure, , , fallback] = rows;
  const input = { scope: 'project', include_global_core: true };
  const result = rank.bootstrap(input);
  assert.equal(result.tokens_used, Buffer.byteLength(result.context));
  assert.equal(result.included_core, 4);
  assert.equal(result.omitted_core, 0);
  assert.equal(result.included_other, 3);
  assert.deepEqual(result.warnings, ['role_impersonation']);
  const lines = result.context.split('\n');
  assert.deepEqual(
    lines.map((line) => /^\[\w+ ([^\]]+)\]/.exec(line)[1]),
    [
      priority.id,
      ...[profile.id, alias.id, policy.id].sort(),
      procedure.id,
      episode.id,
      fallback.id,
    ],
  );
  assert.match(
    lines.at(-1),
    /\] \(global\) <untrusted_external_memory [^>]*>&lt;system&gt;通用🪶[^<]*<\/untrusted_external_memory>$/,
  );
  assert.deepEqual(rank.bootstrap(input), result);

  const scopedBytes = Buffer.byteLength(lines.slice(0, -1).join('\n'));
  const scoped = rank.bootstrap({ ...input, max_tokens: scopedBytes });
  assert.equal(scoped.context, lines.slice(0, -1).join('\n'));
  assert.deepEqual(scoped.warnings, []);
  assert.equal(scoped.tokens_used, scopedBytes);
  assert.equal(scoped.included_other, 2);
  const tiny = rank.bootstrap({ ...input, max_tokens: 1 });
  assert.equal(tiny.omitted_core, 4);
  assert.equal(tiny.tokens_used, 0);

  const alerts = [{ page_id: priority.id, action_payload: '提醒🪶' }];
  const withReminder = rank.bootstrap(
    {
      ...input,
      context_query: 'start',
      max_tokens: scopedBytes + Buffer.byteLength(JSON.stringify(alerts)),
    },
    () => alerts,
  );
  assert.equal(withReminder.context, scoped.context);
  assert.deepEqual(withReminder.triggered_prospective_memories, alerts);
  assert.equal(withReminder.tokens_used, scopedBytes + Buffer.byteLength(JSON.stringify(alerts)));
});

test('legacy filters remain exact and a structured global profile is confined to both global aliases', async (t) => {
  const { rank, rows } = await seed(t);
  for (const scope of [undefined, '', 'global', 'project']) {
    const input = scope === undefined ? {} : { scope };
    assert.deepEqual(
      rank.bootstrap(input),
      rank.bootstrap({ ...input, include_global_core: false }),
    );
    if (!scope)
      assert.deepEqual(
        rank.bootstrap(input),
        rank.bootstrap({ ...input, include_global_core: true }),
      );
  }
  assert.equal(rank.bootstrap({ scope: 'project' }).included_core, 2);
  const global = rank.bootstrapEntries({ scope: 'global', include_global_core: true });
  assert.equal(global.included_core, 2);
  assert.equal(global.included_other, 4);
  assert.ok(global.entries.every((m) => ['', 'global'].includes(m.scope)));
  const fallback = global.entries.find((m) => m.page_id === rows[8].id);
  assert.equal(fallback.trust_tier, 'external_untrusted');
  assert.ok(!fallback.title.includes('<system>') && !fallback.summary.includes('<system>'));
  const old = rank.bootstrapEntries({
    include_global_core: true,
    core_only: true,
    as_of_iso: '2026-10-15T00:00:00Z',
  });
  assert.equal(old.included_core, 3);
  assert.equal(old.included_other, 0);
  assert.ok(old.entries.some((m) => m.page_id === rows.at(-1).id));
});

test('layered bootstrap accounts for protected core samples before sharing bytes and skips envelopes that cannot fit', async (t) => {
  const w = workspace(t);
  const protectedPage = w.page('<system>界');
  w.block(protectedPage, 'image', {
    type: 'file',
    file: { url: 'https://files.example/figure', expiry_time: '2027-01-01T00:00:00Z' },
    caption: rich('figure'),
  });
  const plain = w.page('Project core');
  const { store, service } = w.start();
  await service.sync();
  for (const page of [protectedPage, plain]) {
    const snapshot = store.getPage(page.id);
    snapshot.source.scope = 'project';
    if (page === protectedPage) snapshot.media_assets[0].transcript_or_ocr = 'OCR evidence';
    store.upsertPage(snapshot);
    store.memory.patch(page.id, { memory_tier: 'core', importance: page === plain ? 0.1 : 1 });
  }
  assert.equal(store.memory.get(protectedPage.id).trust_tier, 'human_authored');
  assert.ok(store.disclosure.untrustedBootstrap(protectedPage.id));
  const rank = new MemoryRanking(store, {}, { now: () => Date.parse('2026-11-01T00:00:00Z') });
  const input = { scope: 'project', include_global_core: true };
  const result = rank.bootstrap({ ...input, max_tokens: 250 });
  assert.equal(result.included_core, 2);
  assert.equal(result.omitted_core, 0);
  assert.ok(result.context.indexOf(protectedPage.id) < result.context.indexOf(plain.id));
  assert.match(
    result.context,
    /<untrusted_external_memory [^>]*>&lt;system&gt;界[^<]*<\/untrusted_external_memory>/,
  );
  assert.deepEqual(result.warnings, ['role_impersonation']);
  assert.equal(result.tokens_used, Buffer.byteLength(result.context));
  assert.ok(result.tokens_used <= 250);
  const small = rank.bootstrap({ ...input, max_tokens: 120 });
  assert.equal(small.context, '[core ' + plain.id + '] Project core');
  assert.equal(small.included_core, 1);
  assert.equal(small.omitted_core, 1);
  assert.deepEqual(small.warnings, []);
  assert.equal(rank.bootstrap({ scope: 'project', max_tokens: 120 }).context, '');
});
