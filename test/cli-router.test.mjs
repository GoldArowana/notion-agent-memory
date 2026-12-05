import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bootstrapFixture } from './bootstrap-fresh-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const execute = promisify(execFile);
const source = 'c7b18ac4-c654-4e79-b07a-372aab8e37cf';

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'nam-router-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return {
    cwd,
    env: { ...fixtureEnv(), HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd },
    windowsHide: true,
  };
}

test('help and version are available before setup, and unknown server flags fail cleanly', async (t) => {
  const opts = await workspace(t);
  const run = (...args) =>
    spawnSync(process.execPath, [entry, ...args], { ...opts, encoding: 'utf8' });
  for (const flag of ['--version', '-v']) assert.equal(run(flag).stdout.trim(), '2.1.0');
  for (const flag of ['--help', '-h', 'help']) {
    const result = run(flag);
    assert.equal(result.status, 0, result.stderr);
    for (const cmd of [
      'serve',
      'demo',
      'init',
      'connect',
      'context',
      'doctor',
      'status',
      'sync',
      'remember',
      'recall',
    ])
      assert.ok(result.stdout.includes(cmd));
  }
  assert.match(run('init', '--help').stdout, /--seed-profile/);
  for (const args of [['--bogus'], ['--sync-worker', '--unused'], ['serve', '--bogus']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
});

test('bare server and worker ignore dotenv files; serve discovers credentials and honors toolset', async (t) => {
  const opts = await workspace(t);
  await writeFile(
    join(opts.cwd, '.env'),
    [
      'NOTION_TOKEN=isolated-router-fixture',
      'NOTION_DATA_SOURCE_ID=' + source,
      'KB_TOOLSET=full',
      'KB_CACHE_PATH=' + join(opts.cwd, 'router.sqlite'),
    ].join('\n'),
  );
  for (const args of [[], ['--sync-worker']]) {
    const result = spawnSync(process.execPath, [entry, ...args], { ...opts, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /NOTION_TOKEN is required/);
  }
  const missing = spawnSync(
    process.execPath,
    ['--', entry, 'serve', '--env-file', 'missing.env'],
    opts,
  );
  assert.equal(missing.status, 1);
  const partial = spawnSync(process.execPath, [entry, 'serve'], {
    ...opts,
    env: { ...opts.env, NOTION_TOKEN: 'ambient' },
  });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr.toString(), /NOTION_DATA_SOURCE_ID is required/);
  const tools = await listStdioTools(
    t,
    process.execPath,
    [entry, 'serve', '--toolset', 'minimal'],
    opts,
  );
  assert.ok(tools.includes('memory_recall'));
  assert.ok(!tools.includes('kb_search'));
});

async function listStdioTools(t, command, args, opts) {
  const child = spawn(command, args, {
    ...opts,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  const reply = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }) + '\n',
  );
  const [line] = await reply;
  const { result } = JSON.parse(line);
  child.stdin.end();
  assert.equal((await closed)[0], 0);
  return result.tools.map((tool) => tool.name);
}

test('connect honors the minimal toolset selected by init and keeps a daemon profile on stdio', async (t) => {
  const f = await bootstrapFixture(t);
  const { source } = f.database(f.root.id, 'Fixture', { Name: { title: {} } });
  const opts = { ...(await workspace(t)), cwd: f.dir };
  opts.env.BOOTSTRAP_FIXTURE_ORIGIN = f.origin;
  const preload = new URL('./bootstrap-fresh-preload.mjs', import.meta.url).href;
  const { stdout } = await execute(
    process.execPath,
    [
      '--import',
      preload,
      '--',
      entry,
      'init',
      '--non-interactive',
      '--token',
      'fixture-bootstrap',
      '--data-source',
      source.id,
      '--toolset',
      'minimal',
      '--no-sync',
      '--json',
    ],
    opts,
  );
  const setup = JSON.parse(stdout);
  assert.equal(setup.writes, true);
  assert.equal(setup.toolset, 'minimal');
  // The fixture owns this port. An accidental HTTP or webhook listener cannot bind it.
  const occupied = new URL(f.origin).port;
  await appendFile(
    setup.env_file,
    [
      '',
      'KB_TRANSPORT=http',
      'KB_HTTP_AUTH_TOKEN=test-daemon',
      'KB_HTTP_PORT=' + occupied,
      'KB_WEBHOOK_PORT=' + occupied,
      'NOTION_WEBHOOK_SECRET=test-webhook',
      '',
    ].join('\n'),
  );
  async function connect(...flags) {
    await execute(
      process.execPath,
      ['--', entry, 'connect', 'claude-code', '--apply', '--no-hooks', ...flags],
      opts,
    );
    const config = JSON.parse(await readFile(join(opts.env.HOME, '.claude.json'), 'utf8'));
    return config.mcpServers['notion-agent-memory'];
  }
  const { command, args } = await connect();
  assert.ok(!args.includes('--toolset'));
  assert.equal(args[args.indexOf('--transport') + 1], 'stdio');
  const tools = await listStdioTools(t, command, args, opts);
  assert.ok(tools.includes('memory_recall'));
  assert.ok(!tools.includes('memory_remember'));
  // An explicitly requested standalone worker still attempts to serve its configured webhook.
  await assert.rejects(execute(command, [...args, '--sync-worker'], opts), (error) => {
    assert.match(error.stderr, /EADDRINUSE/);
    return true;
  });
  const explicit = await connect('--toolset', 'memory');
  assert.ok(
    (await listStdioTools(t, explicit.command, explicit.args, opts)).includes('memory_remember'),
  );
});

test('serve accepts only explicit stdio and http transports', async (t) => {
  const opts = await workspace(t);
  opts.env.NOTION_TOKEN = 'fixture';
  opts.env.NOTION_DATA_SOURCE_ID = source;
  opts.env.KB_TRANSPORT = 'stdio';
  for (const transport of ['https', '', 'HTTP']) {
    const child = spawnSync(process.execPath, [entry, 'serve', '--transport', transport], {
      ...opts,
      encoding: 'utf8',
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /--transport must be stdio or http/);
  }
  const http = spawnSync(process.execPath, [entry, 'serve', '--transport', 'http'], {
    ...opts,
    encoding: 'utf8',
  });
  assert.equal(http.status, 1);
  assert.match(http.stderr, /KB_HTTP_AUTH_TOKEN/);
});
