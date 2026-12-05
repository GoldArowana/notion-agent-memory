import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { finalFixture, rich, stdioMeta } from './final-runtime-fixture.mjs';

const readTools = ['kb_status', 'kb_sync', 'memory_bootstrap', 'memory_expand', 'memory_recall'];

async function rpc(app, method, params = {}) {
  const reply = await app.rpc(method, app.base ? params : { ...params, _meta: stdioMeta });
  assert.ok(!reply.error, JSON.stringify(reply.error));
  return reply.result;
}

function seed(fixture, scope, tier, title, text) {
  const page = fixture.page(title, fixture.sources[0], scope);
  page.properties.Tier = { type: 'select', select: { name: tier } };
  fixture.append(page, { type: 'paragraph', paragraph: { rich_text: rich(text) } });
  return page.id;
}

async function readMarkdown(app, uri) {
  const { contents } = await rpc(app, 'resources/read', { uri });
  assert.equal(contents.length, 1);
  assert.equal(contents[0].mimeType, 'text/markdown');
  return contents[0].text;
}

async function loadPrompt(app, args) {
  const { messages } = await rpc(app, 'prompts/get', {
    name: 'load-user-context',
    arguments: args,
  });
  return messages.map(({ content }) => content.text).join('\n');
}

test('stdio memory profile warms a scoped resource, layers both global aliases, and replays a generated write ID', async (t) => {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const scope = 'engine/发布';
  const first = seed(f, '', 'core', 'Review language', 'Write reviews in Mandarin.');
  const second = seed(f, 'global', 'core', 'User preference', 'Prefer small review batches.');
  const project = seed(f, scope, 'core', 'Release train', 'Run canaries before deployment.');
  const recent = seed(f, scope, 'procedural', 'Release verification', 'Compare the canary logs.');
  const outside = seed(f, 'another-team', 'core', 'Private project', 'Other project only.');
  const app = await f.launch({ models: false, toolset: 'memory', staleSeconds: 3600 });
  const listed = await rpc(app, 'tools/list');
  assert.deepEqual(
    listed.tools.map(({ name }) => name).sort(),
    [...readTools, 'memory_arm_trigger', 'memory_remember', 'memory_supersede'].sort(),
  );
  const skipped = await app.call('memory_bootstrap', { scope, sync_if_stale: false });
  assert.equal(skipped.included_core, 0);
  assert.equal(f.calls.sourceQueries, 0);

  const markdown = await readMarkdown(app, 'memory://context/' + encodeURIComponent(scope));
  assert.equal(f.calls.sourceQueries, 1);
  assert.match(markdown, /## User Core Profile/);
  assert.ok(markdown.includes('## Project Core (' + scope + ')'), markdown);
  for (const id of [first, second, project, recent]) assert.ok(markdown.includes('[' + id + ']'));
  assert.ok(!markdown.includes(outside));
  assert.ok(Buffer.byteLength(markdown) <= 2000);

  const profile = await readMarkdown(app, 'memory://profile');
  assert.ok(profile.includes(first) && profile.includes(second));
  for (const id of [project, recent, outside]) assert.ok(!profile.includes(id));
  const local = await app.call('memory_bootstrap', { scope });
  assert.equal(local.included_core, 1);
  assert.ok(local.context.includes(project));
  const layered = await app.call('memory_bootstrap', { scope, include_global_core: true });
  assert.equal(layered.included_core, 3);
  assert.equal(f.calls.sourceQueries, 1);

  const input = {
    scope,
    resolution: 'create',
    memory_tier: 'procedural',
    text: 'Escalate a failed production canary to release operations.',
  };
  const receipt = await app.call('memory_remember', input);
  assert.match(
    receipt.operation_id,
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
  );
  assert.deepEqual(
    await app.call('memory_remember', { ...input, operation_id: receipt.operation_id }),
    receipt,
  );
  assert.equal(f.calls.creates, 1);
});

test('HTTP minimal prompt syncs a cold cache, reuses it after restart, and serves reads when Notion is unavailable', async (t) => {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const project = seed(f, 'build', 'core', 'Build policy', 'Run artifact checksums.');
  const decision = seed(
    f,
    'build',
    'semantic',
    'Cinnabar decision',
    'Cinnabar selects a reproducible image.',
  );
  const outside = seed(f, 'private', 'semantic', 'Cinnabar secret', 'Unrelated project.');
  const options = {
    http: true,
    models: false,
    writes: true,
    toolset: 'minimal',
    staleSeconds: 3600,
  };
  const app = await f.launch(options);
  const listed = await rpc(app, 'tools/list');
  assert.deepEqual(listed.tools.map(({ name }) => name).sort(), readTools);
  const status = await rpc(app, 'resources/read', { uri: 'memory://status' });
  assert.equal(status.contents[0].mimeType, 'application/json');
  assert.equal(JSON.parse(status.contents[0].text).data_source_id, f.sources[0]);
  assert.equal(f.calls.sourceQueries, 0);

  const args = { scope: 'build', task: 'Cinnabar', max_tokens: '1800' };
  const prompt = await loadPrompt(app, args);
  assert.ok(prompt.includes(project) && prompt.includes(decision), prompt);
  assert.ok(!prompt.includes(outside));
  assert.equal(f.calls.sourceQueries, 1);
  await app.stop();

  f.faults.sourceQueries = true;
  const fresh = await f.launch(options);
  assert.ok((await readMarkdown(fresh, 'memory://context/build')).includes(project));
  assert.equal(f.calls.sourceQueries, 1);
  await fresh.stop();
  await delay(1100);
  const stale = await f.launch({ ...options, staleSeconds: 1 });
  const bootstrap = await stale.call('memory_bootstrap', { scope: 'build', sync_if_stale: true });
  assert.ok(bootstrap.context.includes(project));
  assert.ok(bootstrap.warnings.some((warning) => warning.includes('Serving cached context')));
  assert.ok(f.calls.sourceQueries > 1);
  const degraded = await loadPrompt(stale, args);
  assert.ok(degraded.includes(decision) && degraded.includes(project));
  assert.doesNotMatch(degraded, /Private fixture diagnostic/);
  assert.equal(f.calls.writes.length, 0);
});

test('a task prompt delivers a scoped reminder once, after a budget too small to display it', async (t) => {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const scope = 'release';
  const project = seed(f, scope, 'core', 'Release checks', 'Use the release checklist.');
  const app = await f.launch({ models: false, toolset: 'memory' });
  const first = await app.call('memory_bootstrap', { scope, sync_if_stale: true });
  assert.ok(first.context.includes(project));
  assert.equal(f.calls.sourceQueries, 1);
  const input = {
    scope,
    page_id: project,
    trigger_kind: 'time_window',
    trigger_after_iso: '2000-01-01T00:00:00Z',
    action_payload: 'Contact the canary owner.',
  };
  const armed = await app.call('memory_arm_trigger', input);
  assert.deepEqual(
    await app.call('memory_arm_trigger', { ...input, operation_id: armed.operation_id }),
    armed,
  );
  const args = { scope, task: 'Release checks' };
  const tiny = await loadPrompt(app, { ...args, max_tokens: '8' });
  assert.ok(!tiny.includes(input.action_payload));
  const prompt = await loadPrompt(app, args);
  assert.match(prompt, /## Active Reminders/);
  assert.ok(prompt.includes(input.action_payload));
  assert.ok(!(await loadPrompt(app, args)).includes(input.action_payload));
  assert.equal(f.calls.creates, 1);
});
