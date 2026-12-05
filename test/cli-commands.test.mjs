import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { supportsNodeVersion } from '../dist/version.js';
import { finalFixture, rich } from './final-runtime-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const preload = new URL('./perception-runtime-preload.mjs', import.meta.url).href;

async function fixture(t, writes = true) {
  const f = await finalFixture(t, {
    properties: { Tier: 'select', Importance: 'number', Status: 'select' },
  });
  const home = dirname(f.cache);
  const cwd = join(home, 'catalog');
  await mkdir(cwd);
  const file = join(home, 'private.env');
  await writeFile(
    file,
    [
      'NOTION_TOKEN=fixture-notion',
      'NOTION_DATA_SOURCE_ID=' + f.sources[0],
      'KB_CACHE_PATH=' + JSON.stringify(f.cache.replaceAll('\\', '/')),
      'KB_ENABLE_WRITES=' + writes,
    ].join('\n'),
    { mode: 0o600 },
  );
  const env = {
    ...fixtureEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PERCEPTION_TEST_ENDPOINT: f.origin,
  };
  async function run(...args) {
    // The preload redirects Notion to the loopback fixture and rejects every other remote origin.
    return exec(
      process.execPath,
      ['--experimental-test-module-mocks', '--import', preload, entry, ...args, '--env-file', file],
      { cwd, env, timeout: 15_000, windowsHide: true },
    );
  }
  const json = async (...args) => {
    const { stdout, stderr } = await run(...args, '--json');
    assert.doesNotMatch(stdout + stderr, /fixture-notion/);
    return JSON.parse(stdout);
  };
  return { ...f, home, cwd, file, run, json };
}

test('doctor checks the selected env, SQLite integrity, providers and isolated harness configs', async (t) => {
  const f = await fixture(t);
  const codexPath = join(f.home, '.codex', 'config.toml');
  await mkdir(dirname(codexPath));
  await writeFile(codexPath, '[mcp_servers.notion_agent_memory]\ncommand = "node"\n');
  const offline = await f.json('doctor', '--offline');
  assert.equal(offline.ok, true);
  assert.equal(offline.node.ok, true);
  assert.deepEqual(offline.required, { NOTION_TOKEN: true, NOTION_DATA_SOURCE_ID: true });
  assert.equal(offline.env_file.path, f.file);
  assert.equal(offline.env_file.present, true);
  if (process.platform !== 'win32') assert.equal(offline.env_file.private, true);
  assert.ok(offline.cache.schema_version > 0);
  assert.equal(offline.cache.quick_check, 'ok');
  assert.equal(offline.cache.pages, 0);
  assert.deepEqual(offline.cache.tiers, { core: 0, semantic: 0, procedural: 0, episodic: 0 });
  assert.ok(Object.hasOwn(offline.providers, 'embedding_model'));
  assert.equal(offline.notion.status, 'offline');
  for (const name of ['codex', 'cursor', 'windsurf', 'antigravity', 'claude-code']) {
    const client = offline.harnesses.find((h) => h.client === name);
    assert.ok(client, name);
    assert.equal(client.connected, name === 'codex');
    assert.ok(client.path.startsWith(f.home), client.path);
    assert.match(client.command, new RegExp('connect ' + name));
  }
  const online = await f.json('doctor');
  assert.equal(online.notion.status, 'reachable');
  assert.equal(online.ok, true);
});

test('doctor enforces the package minimum Node release down to the patch version', () => {
  assert.equal(supportsNodeVersion('24.0.0'), false);
  assert.equal(supportsNodeVersion('24.22.0'), false);
  assert.equal(supportsNodeVersion('24.22.1-rc.1'), false);
  assert.equal(supportsNodeVersion('24.22.1'), true);
  assert.equal(supportsNodeVersion('25.0.0'), true);
});

test('doctor validates runtime settings during offline checks', async (t) => {
  const f = await fixture(t);
  const base = (await readFile(f.file, 'utf8')).replace(/^KB_ENABLE_WRITES=.*$/m, '');
  for (const [name, value] of [
    ['KB_TOOLSET', 'invalid'],
    ['KB_ENABLE_WRITES', 'yes'],
    ['KB_AUTO_SYNC_STALE_SECONDS', '-1'],
  ]) {
    await writeFile(f.file, base + '\n' + name + '=' + value);
    await assert.rejects(f.run('doctor', '--offline', '--json'), (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.notion.status, 'offline');
      assert.equal(report.cache.quick_check, 'ok');
      assert.ok(report.errors.some((message) => message.includes(name)));
      return true;
    });
  }
});

test('sync and status reflect full, incremental, single-page and tombstone inventories', async (t) => {
  const f = await fixture(t);
  const core = f.page('Shared preferences', f.sources[0], 'global');
  core.properties.Tier = { type: 'select', select: { name: 'core' } };
  f.append(core, { type: 'paragraph', paragraph: { rich_text: rich('Prefer structured logs.') } });
  const previous = f.page('Previous project', f.sources[0], 'catalog');
  previous.properties.Tier = { type: 'select', select: { name: 'episodic' } };
  const full = await f.json('sync', '--mode', 'full');
  assert.equal(full.mode, 'full');
  assert.equal(full.pagesUpdated, 2);
  const status = await f.json('status');
  assert.equal(status.pages, 2);
  assert.deepEqual(status.tiers, { core: 1, semantic: 0, procedural: 0, episodic: 1 });
  assert.ok(status.chunks >= 2);
  assert.equal(status.embeddings, 0);
  assert.ok(Number.isSafeInteger(status.pending_jobs));
  assert.ok(status.sources.some((s) => s.data_source_id === f.sources[0]));
  assert.ok(Number.isFinite(Date.parse(status.last_sync)));
  const next = f.page('Indexed incrementally', f.sources[0], 'catalog');
  assert.equal((await f.json('sync', '--mode', 'incremental')).mode, 'incremental');
  assert.equal((await f.json('status')).pages, 3);
  next.last_edited_time = f.time();
  assert.equal((await f.json('sync', '--page', next.id)).mode, 'page');
  previous.in_trash = true;
  const sweep = await f.json('sync', '--mode', 'tombstone_sweep');
  assert.equal(sweep.mode, 'tombstone_sweep');
  assert.equal(sweep.pagesArchivedTombstoned, 1);
  assert.equal((await f.json('status')).pages, 2);
});

test('doctor reports missing credentials and a corrupt cache as machine-readable diagnostics', async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.file,
    [
      'NOTION_DATA_SOURCE_ID=' + f.sources[0],
      'KB_CACHE_PATH=' + JSON.stringify(f.cache.replaceAll('\\', '/')),
    ].join('\n'),
  );
  await writeFile(f.cache, 'This is not a SQLite database.');
  await assert.rejects(f.run('doctor', '--offline', '--json'), (error) => {
    assert.ok(error.code > 0);
    const report = JSON.parse(error.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.required.NOTION_TOKEN, false);
    assert.equal(report.required.NOTION_DATA_SOURCE_ID, true);
    assert.ok(report.errors.some((message) => /cache|sqlite|database/i.test(message)));
    assert.ok(report.harnesses.length >= 5);
    return true;
  });
});

test('remember captures typed properties under auto-scope and recall returns scoped block citations', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, '.notion-memory.json'), JSON.stringify({ scope: 'build' }));
  const text = 'Persist the periwinkle checkpoint after every stage.';
  const receipt = await f.json(
    'remember',
    text,
    '--title',
    'Build checkpoints',
    '--auto-scope',
    '--tier',
    'procedural',
    '--status',
    'fact',
    '--importance',
    '0.8',
  );
  assert.equal(receipt.action, 'ADD');
  assert.equal(f.calls.creates, 1);
  const p = f.pages.get(receipt.page_id);
  assert.equal(p.properties.Name.title[0].text.content, 'Build checkpoints');
  assert.equal(p.properties.Scope.rich_text[0].text.content, 'build');
  assert.equal(p.properties.Tier.select.name, 'procedural');
  assert.equal(p.properties.Status.select.name, 'fact');
  assert.equal(p.properties.Importance.number, 0.8);
  const block = [...f.blocks.values()].find((b) =>
    b.paragraph?.rich_text.some((r) => r.text.content.includes('periwinkle')),
  );
  assert.ok(block);
  const result = await f.json('recall', 'periwinkle', '--auto-scope', '--limit', '1');
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0];
  assert.equal(hit.page_id, p.id);
  assert.ok(Number.isFinite(hit.memory_score));
  const anchor = '#' + block.id.replaceAll('-', '');
  assert.ok([hit, ...hit.additional_citations].some((c) => c.url.endsWith(anchor)));
  const human = await f.run('recall', 'periwinkle', '--scope', 'build');
  assert.ok(human.stdout.includes(anchor));
  assert.match(human.stdout, /score/i);
  assert.equal((await f.json('recall', 'periwinkle', '--scope', 'elsewhere')).hits.length, 0);
  const earlier = await f.json('recall', 'periwinkle', '--as-of', '2000-01-01T00:00:00Z');
  assert.equal(earlier.hits.length, 0);
  const compact = await f.json(
    'recall',
    'periwinkle',
    '--history',
    '--detail',
    'l0',
    '--max-tokens',
    '1500',
  );
  assert.equal(compact.hits[0].detail_level, 'l0');
  assert.ok(compact.tokens_used <= 1500);
});

test('remember replays a supplied operation ID across CLI sessions', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  const args = ['remember', 'Save the agreed review order.', '--operation-id', id];
  const original = await f.json(...args);
  assert.equal(original.operation_id, id);
  assert.deepEqual(await f.json(...args), original);
  assert.ok((await f.run(...args)).stdout.includes(id));
  await assert.rejects(f.run('remember', 'A different request', '--operation-id', id), (error) => {
    assert.ok(error.stderr.includes(id));
    return true;
  });
  await assert.rejects(
    f.run('remember', 'Invalid request', '--operation-id', 'bad-id'),
    /must be a UUID/,
  );
  assert.equal(f.calls.creates, 1);
});

test('disabled writes and invalid options fail cleanly before any remote mutation', async (t) => {
  const f = await fixture(t, false);
  for (const [args, hint] of [
    [['remember', 'Retain my preference'], /KB_ENABLE_WRITES=true/],
    [['sync', '--mode', 'purge'], /mode/i],
    [['recall', 'query', '--limit', '0'], /limit|integer/i],
  ]) {
    await assert.rejects(f.run(...args), (error) => {
      assert.ok(error.code > 0);
      assert.match(error.stderr, hint);
      assert.doesNotMatch(error.stderr + error.stdout, /fixture-notion/);
      return true;
    });
  }
  assert.equal(f.calls.writes.length, 0);
});
