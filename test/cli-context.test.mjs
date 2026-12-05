import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runContext } from '../dist/cli/context.js';
import { resolveScope } from '../dist/cli/scope.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { finalFixture } from './final-runtime-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';
import { rich, workspace } from './sync-notion-fixture.mjs';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));

test('auto-scope selects the closest override and confines discovery to the repository', (t) => {
  const dir = dirname(workspace(t).file);
  const repo = join(dir, 'Fallback Name');
  const nested = join(repo, 'packages', 'api');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  // Test the standalone-directory branch even when the test runner puts TEMP
  // inside its own checkout. All filesystem probes stay inside the fixture.
  const probe = fs.existsSync;
  const isolated = t.mock.method(
    fs,
    'existsSync',
    (path) => path.startsWith(dir + sep) && probe(path),
  );
  syncBuiltinESMExports();
  try {
    assert.equal(resolveScope(undefined, true, dir), basename(dir).toLowerCase());
  } finally {
    isolated.mock.restore();
    syncBuiltinESMExports();
  }
  writeFileSync(join(dir, '.notion-memory.json'), JSON.stringify({ scope: 'outside' }));
  assert.equal(resolveScope(undefined, true, nested), 'fallback-name');
  for (const url of [
    'git@example.test:owner/Catalog_API.git',
    'https://example.test/owner/Catalog_API.git/',
  ]) {
    writeFileSync(
      join(repo, '.git', 'config'),
      '[remote "other"]\nurl=x/y.git\n[remote "origin"]\nurl = ' + url + '\n',
    );
    assert.equal(resolveScope(undefined, true, nested), 'catalog-api');
  }
  writeFileSync(join(repo, '.notion-memory.json'), JSON.stringify({ scope: '  Catalog/UI  ' }));
  assert.equal(resolveScope(undefined, true, nested), 'Catalog/UI');
  writeFileSync(join(nested, '.notion-memory.json'), JSON.stringify({ scope: 'Catalog/API' }));
  assert.equal(resolveScope(undefined, true, nested), 'Catalog/API');
  assert.equal(resolveScope('  override  ', false, nested), 'override');
  assert.throws(() => resolveScope('override', true, nested), /Choose one/);
  writeFileSync(join(nested, '.notion-memory.json'), '{}');
  assert.throws(() => resolveScope(undefined, true, nested), /nonempty scope/);
});

test('context CLI emits four formats from SQLite without any fetch, including task recall', async (t) => {
  const w = workspace(t);
  const global = w.page('Prefer small reviews');
  const project = w.page('Use the catalog schema');
  const decision = w.page('Catalog database');
  const body = w.block(decision, 'paragraph', { rich_text: rich('The catalog uses PostgreSQL.') });
  const { store, service } = w.start();
  await service.sync();
  for (const [id, scope, memory_tier] of [
    [global.id, 'global', 'core'],
    [project.id, 'catalog', 'core'],
    [decision.id, 'catalog', 'semantic'],
  ]) {
    const snapshot = store.getPage(id);
    snapshot.source.scope = scope;
    store.upsertPage(snapshot);
    store.memory.patch(id, { memory_tier });
  }
  const home = dirname(w.file);
  const repo = join(home, 'project'),
    nested = join(repo, 'src');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested);
  writeFileSync(
    join(repo, '.git', 'config'),
    '[remote "origin"]\nurl = ssh://git@local/owner/Catalog.git\n',
  );
  const environment = join(home, 'hook.env');
  // No token is needed to read the local cache. Any accidental provider call
  // immediately fails the child, including calls through the embedding path.
  writeFileSync(
    environment,
    [
      'NOTION_DATA_SOURCE_ID=' + w.ids[0],
      'KB_CACHE_PATH=' + w.file,
      'KB_EMBEDDING_MODEL=model',
      'KB_EMBEDDING_BASE_URL=http://127.0.0.1:1/v1',
      'KB_RERANK_MODEL=model',
      'KB_RERANK_BASE_URL=http://127.0.0.1:1/v1',
      'KB_AUTO_SYNC_STALE_SECONDS=1',
    ].join('\n'),
  );
  async function cli(format, ...args) {
    const { stdout } = await run(
      process.execPath,
      [
        '--import',
        'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(91)',
        entry,
        'context',
        '--env-file',
        environment,
        '--cwd',
        nested,
        '--auto-scope',
        '--query',
        'PostgreSQL',
        '--context-query',
        'database selection',
        '--format',
        format,
        ...args,
      ],
      { cwd: home, env: { ...fixtureEnv(), HOME: home, USERPROFILE: home } },
    );
    return stdout.trimEnd();
  }
  const md = await cli('markdown');
  assert.match(md, /## User Core Profile/);
  assert.match(md, /## Project Core \(catalog\)/);
  assert.ok(md.includes(decision.id));
  const json = JSON.parse(await cli('json', '--max-tokens', '1400'));
  assert.equal(json.scope, 'catalog');
  assert.equal(json.stats.max_tokens, 1400);
  assert.ok(json.recalled_hits[0].citations.some((c) => c.block_id === body.id));
  assert.deepEqual(JSON.parse(await cli('claude-hook')), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: md },
  });
  assert.ok((await cli('xml')).includes('<![CDATA[' + md + ']]>'));
  assert.deepEqual(JSON.parse(await cli('json', '--no-global')).global_core, []);
  writeFileSync(join(repo, '.notion-memory.json'), '{"scope":"another-project"}');
  assert.deepEqual(JSON.parse(await cli('json')).project_core, []);
});

test('context stale refresh warms a cold cache, honors freshness and bounds retry waits', async (t) => {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const p = f.page('Release policy', f.sources[0], 'catalog');
  p.properties.Tier = { type: 'select', select: { name: 'core' } };
  const dir = dirname(f.cache);
  const env = {
    NOTION_TOKEN: 'fixture-notion',
    NOTION_DATA_SOURCE_ID: f.sources[0],
    KB_CACHE_PATH: f.cache,
    KB_AUTO_SYNC_STALE_SECONDS: '0',
  };
  const args = ['--scope', 'catalog', '--sync-if-stale', '--format', 'json'];
  const options = {
    cwd: dir,
    homeDir: dir,
    env,
    syncTimeoutMs: 8000,
    fetch: (input, init) => {
      const url = new URL(input);
      return fetch(new URL('/notion' + url.pathname + url.search, f.origin), init);
    },
  };
  const first = JSON.parse(await runContext(args, options));
  assert.equal(first.project_core[0].page_id, p.id);
  assert.equal(f.calls.sourceQueries, 1);
  await runContext(args, options);
  assert.equal(
    f.calls.sourceQueries,
    1,
    '0 falls back to 300s for an explicitly requested refresh',
  );
  await runContext(args, {
    ...options,
    env: { ...env, KB_EXTRA_DATA_SOURCE_IDS: f.sources[1] },
  });
  assert.equal(f.calls.sourceQueries, 3, 'adding a source initiates a new inventory');
  const store = new SqliteStore(f.cache);
  store.setState('last_content_sync_at:' + f.sources[0], '2000-01-01T00:00:00Z');
  store.close();
  let requested = 0;
  const started = performance.now();
  const offline = JSON.parse(
    await runContext(args, {
      ...options,
      syncTimeoutMs: 250,
      fetch: async () => {
        requested++;
        return new Response('Private failure detail', {
          status: 429,
          headers: { 'Retry-After': '60' },
        });
      },
    }),
  );
  assert.ok(performance.now() - started < 5000);
  assert.equal(requested, 1);
  assert.equal(offline.project_core[0].page_id, p.id);
  assert.ok(offline.warnings.some((w) => /timed out.*Serving cached context/.test(w)));
  assert.ok(!offline.warnings.join(' ').includes('Private failure'));
  const stalled = JSON.parse(
    await runContext(args, {
      ...options,
      syncTimeoutMs: 250,
      fetch: () => new Promise(() => {}),
    }),
  );
  assert.equal(stalled.project_core[0].page_id, p.id);
  assert.ok(stalled.warnings.some((warning) => warning.includes('timed out')));
});

test('a narrower hook refresh preserves other connections’ indexed sources on success and failure', async (t) => {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const [primary, extra] = f.sources;
  const page = f.page('Primary decision', primary, 'catalog');
  const other = f.page('Additional source decision', extra, 'catalog');
  for (const p of [page, other]) p.properties.Tier = { type: 'select', select: { name: 'core' } };
  const args = ['--scope', 'catalog', '--sync-if-stale', '--format', 'json'];
  const env = {
    NOTION_TOKEN: 'fixture-notion',
    NOTION_DATA_SOURCE_ID: primary,
    KB_CACHE_PATH: f.cache,
  };
  const options = { cwd: dirname(f.cache), homeDir: dirname(f.cache), env, syncTimeoutMs: 8000 };
  const localFetch = (input, init) => {
    const url = new URL(input);
    return fetch(new URL('/notion' + url.pathname + url.search, f.origin), init);
  };
  const wide = JSON.parse(
    await runContext(args, {
      ...options,
      env: { ...env, KB_EXTRA_DATA_SOURCE_IDS: 'notes=' + extra },
      fetch: localFetch,
    }),
  );
  assert.ok(wide.project_core.some((p) => p.page_id === other.id));

  const shared = new SqliteStore(f.cache);
  try {
    shared.selectSources(primary, [extra]);
    const otherSource = () => shared.dataSources().find((s) => s.data_source_id === extra);
    const original = otherSource();
    assert.equal(original.role, 'notes');
    const snapshot = shared.getPage(other.id);
    assert.equal(snapshot.source.status, 'active');
    for (const reachable of [true, false]) {
      shared.setState('last_content_sync_at:' + primary, '2000-01-01T00:00:00Z');
      const requests = [];
      const brief = JSON.parse(
        await runContext(args, {
          ...options,
          fetch(input, init) {
            requests.push(new URL(input).pathname);
            return reachable
              ? localFetch(input, init)
              : Promise.resolve(new Response(null, { status: 403 }));
          },
        }),
      );
      assert.ok(requests.some((p) => p.includes(primary)));
      assert.ok(!requests.some((p) => p.includes(extra)));
      assert.equal(
        brief.warnings.some((w) => /sync failed/i.test(w)),
        !reachable,
      );
      assert.deepEqual(
        brief.project_core.map((p) => p.page_id),
        [page.id],
      );
      assert.deepEqual(otherSource(), original);
      assert.deepEqual(shared.getPage(other.id), snapshot);
    }
  } finally {
    shared.close();
  }
});

test('a local context query delivers a scoped reminder once across CLI sessions', async (t) => {
  const f = await finalFixture(t);
  const writer = await f.launch({ models: false });
  await writer.call('memory_arm_trigger', {
    operation_id: randomUUID(),
    scope: 'catalog',
    trigger_kind: 'semantic_context',
    condition_text: 'release database migration',
    action_payload: 'Review the catalog migration checklist.',
  });
  await writer.stop();
  const dir = dirname(f.cache);
  const options = {
    cwd: dir,
    homeDir: dir,
    env: { NOTION_DATA_SOURCE_ID: f.sources[0], KB_CACHE_PATH: f.cache },
  };
  const args = [
    '--scope',
    'catalog',
    '--context-query',
    'release database migration',
    '--format',
    'json',
  ];
  const alerts = JSON.parse(await runContext(args, options)).triggered_prospective_memories;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].matched_by, 'lexical');
  assert.equal(alerts[0].action_payload, 'Review the catalog migration checklist.');
  assert.deepEqual(JSON.parse(await runContext(args, options)).triggered_prospective_memories, []);
});

test('empty and unconfigured SessionStart hooks return one-line setup hints', async (t) => {
  const w = workspace(t);
  const dir = dirname(w.file);
  const options = { env: {}, cwd: dir, homeDir: dir };
  const args = ['--format', 'claude-hook'];
  for (const env of [{}, { NOTION_DATA_SOURCE_ID: randomUUID(), KB_CACHE_PATH: w.file }]) {
    const hook = JSON.parse(await runContext(args, { ...options, env })).hookSpecificOutput;
    assert.equal(hook.hookEventName, 'SessionStart');
    assert.match(hook.additionalContext, /^[^\r\n]+notion-agent-memory (init|sync)[^\r\n]+$/);
    assert.equal(existsSync(w.file), false);
  }
  const noSqlite = `import { registerHooks } from 'node:module';
    registerHooks({resolve(id, context, next) {
      if (id === 'node:sqlite') throw new Error('Unconfigured hook loaded SQLite');
      return next(id, context);
    }});`;
  const { stdout } = await run(
    process.execPath,
    [
      '--import',
      'data:text/javascript,' + encodeURIComponent(noSqlite),
      entry,
      'context',
      ...args,
      '--auto-scope',
      '--sync-if-stale',
    ],
    { cwd: dir, env: { ...fixtureEnv(), HOME: dir, USERPROFILE: dir } },
  );
  assert.equal(JSON.parse(stdout).hookSpecificOutput.hookEventName, 'SessionStart');
  const store = new SqliteStore(w.file);
  store.bind(w.ids[0]);
  store.close();
  const empty = JSON.parse(
    await runContext(args, {
      ...options,
      env: { NOTION_DATA_SOURCE_ID: w.ids[0], KB_CACHE_PATH: w.file },
    }),
  );
  assert.match(empty.hookSpecificOutput.additionalContext, /No indexed Notion memories/);
  await assert.rejects(
    runContext([...args, '--env-file', 'missing.env'], options),
    /does not exist/,
  );
  await assert.rejects(runContext([...args, '--max-tokens', '0'], options), /max-tokens/);
  await assert.rejects(runContext(['--format', 'bogus'], options), /--format/);
});
