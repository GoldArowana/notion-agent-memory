import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runConnect, detectHarnesses } from '../dist/cli/connect.js';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-connect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const homeDir = join(dir, 'home');
  const cwd = join(dir, 'repo');
  mkdirSync(homeDir);
  mkdirSync(cwd);
  return { homeDir, cwd, entryPath: entry };
}
function save(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}
const read = (path) => readFileSync(path, 'utf8');
const json = (path) => JSON.parse(read(path));
const name = 'notion-agent-memory';

test('Claude Code project preview and apply preserve other servers, settings, hooks, and user rules', async (t) => {
  const paths = fixture(t);
  const mcp = join(paths.cwd, '.mcp.json');
  const settings = join(paths.cwd, '.claude', 'settings.json');
  const rules = join(paths.cwd, 'CLAUDE.md');
  const other = { command: 'other', env: { KEY: 'private fixture only' } };
  const userHook = {
    type: 'command',
    command: 'run-my-setup',
    statusMessage: 'Loading Notion memory context',
  };
  save(mcp, {
    more: 'keep',
    mcpServers: { other, [name]: { timeout: 120, url: 'https://example.invalid', type: 'http' } },
  });
  save(settings, {
    permissions: { allow: ['Read'] },
    hooks: { Stop: [], SessionStart: [{ hooks: [userHook] }] },
  });
  save(rules, '# Existing rules\r\n');
  const originals = [mcp, settings, rules].map(read);
  const args = ['claude-code', '--project', '--with-rules'];
  const preview = await runConnect(args, paths);
  for (const file of [mcp, settings, rules]) assert.ok(preview.includes(file));
  assert.match(preview, /context --auto-scope --sync-if-stale --format claude-hook/);
  assert.doesNotMatch(preview, /private fixture only/);
  assert.deepEqual([mcp, settings, rules].map(read), originals);
  assert.ok(!existsSync(mcp + '.bak'));
  const apply = () => runConnect([...args, '--apply'], paths);
  await apply();
  assert.deepEqual(
    [mcp, settings, rules].map((path) => read(path + '.bak')),
    originals,
  );
  assert.deepEqual(json(mcp), {
    more: 'keep',
    mcpServers: {
      other,
      [name]: {
        timeout: 120,
        command: process.execPath,
        args: [
          '--',
          entry,
          'serve',
          '--transport',
          'stdio',
          '--env-file',
          join(paths.homeDir, '.notion-agent-memory', '.env'),
          '--toolset',
          'memory',
        ],
      },
    },
  });
  const hooks = json(settings).hooks;
  assert.deepEqual(hooks.Stop, []);
  assert.deepEqual(hooks.SessionStart[0].hooks, [userHook]);
  assert.equal(hooks.SessionStart[1].hooks[0].type, 'command');
  assert.deepEqual(json(settings).permissions, { allow: ['Read'] });
  assert.match(read(rules), /^# Existing rules\r\n.*<!-- notion-agent-memory:start -->/s);
  assert.match(await apply(), /Already configured/);
  for (const file of [mcp, settings, rules]) assert.ok(!existsSync(file + '.bak.1'));
  assert.equal(json(settings).hooks.SessionStart.length, 2);
  assert.equal(read(rules).split('<!-- notion-agent-memory:start -->').length, 2);
  assert.ok(detectHarnesses(paths).find((row) => row.client === 'claude-code')?.connected);
});

test('generated Claude hook passes literal paths and arguments to Node through the host shell', async (t) => {
  const paths = fixture(t);
  paths.entryPath = join(paths.cwd, "space ' dollar $ test.mjs");
  save(paths.entryPath, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const envFile = join(paths.cwd, "agent's $env file");
  save(envFile, 'NOTION_TOKEN=fixture');
  await runConnect(['claude-code', '--apply', '--env-file', envFile], paths);
  const hook = json(join(paths.homeDir, '.claude', 'settings.json')).hooks.SessionStart[0].hooks[0];
  const win = process.platform === 'win32';
  if (win) assert.equal(hook.shell, 'powershell');
  const output = execFileSync(
    win ? 'powershell.exe' : '/bin/sh',
    win ? ['-NoProfile', '-NonInteractive', '-Command', hook.command] : ['-c', hook.command],
    {
      cwd: paths.cwd,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, HOME: paths.homeDir, USERPROFILE: paths.homeDir },
    },
  );
  assert.deepEqual(JSON.parse(output), [
    'context',
    '--auto-scope',
    '--sync-if-stale',
    '--format',
    'claude-hook',
    '--env-file',
    envFile,
  ]);
  const next = join(paths.cwd, 'different.env');
  save(next, '');
  await runConnect(['claude-code', '--apply', '--env-file', next], paths);
  const groups = json(join(paths.homeDir, '.claude', 'settings.json')).hooks.SessionStart;
  assert.equal(groups.length, 1);
  assert.ok(groups[0].hooks[0].command.includes('different.env'));
});

test('Codex table updates preserve multiline values, neighboring tables, comments, and the legacy server', async (t) => {
  const paths = fixture(t);
  const path = join(paths.homeDir, '.codex', 'config.toml');
  const before =
    '# user config\r\nprompt = """\r\n[mcp_servers.notion_agent_memory]\r\n"""\r\n[mcp_servers.notion_memory]\r\ncommand = "old-memory"\r\n';
  const after = '\r\n# team server\r\n[[example]]\r\nlabel = "keep"\r\n';
  const source =
    before + "['mcp_servers'.'notion_agent_memory'] # managed\r\ncommand = 'replace'\r\n" + after;
  save(path, source);
  assert.match(
    await runConnect(['codex', '--dry-run'], paths),
    /\[mcp_servers\.notion_agent_memory\]/,
  );
  const run = () => runConnect(['codex', '--apply', '--toolset', 'minimal'], paths);
  await run();
  const next = read(path);
  assert.ok(next.startsWith(before));
  assert.ok(next.endsWith(after));
  assert.match(next, /minimal/);
  assert.doesNotMatch(next, /command = 'replace'/);
  assert.equal(read(path + '.bak'), source);
  await run();
  assert.equal(read(path), next);
  assert.ok(!existsSync(path + '.bak.1'));
});

for (const [client, parts, project] of [
  ['cursor', ['.cursor', 'mcp.json'], true],
  ['windsurf', ['.codeium', 'windsurf', 'mcp_config.json'], false],
  [
    'claude-desktop',
    ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'],
    false,
  ],
  ['antigravity', ['.gemini', 'config', 'mcp_config.json'], false],
  ['openclaw', ['.openclaw', 'openclaw.json'], false],
  ['generic', ['.mcp.json'], true],
]) {
  test(client + ' merges a stdio entry and reruns without duplicate edits', async (t) => {
    const paths = { ...fixture(t), platform: 'darwin' };
    const path = join(project ? paths.cwd : paths.homeDir, ...parts);
    const servers = { existing: { command: 'keep' } };
    const original =
      client === 'openclaw' ? { mcp: { another: true, servers } } : { mcpServers: servers };
    save(path, original);
    const flags = [client, ...(project ? ['--project'] : [])];
    assert.ok((await runConnect(flags, paths)).includes(path));
    await runConnect([...flags, '--apply'], paths);
    const installed = client === 'openclaw' ? json(path).mcp.servers : json(path).mcpServers;
    assert.equal(installed[name].command, process.execPath);
    assert.deepEqual(installed.existing, servers.existing);
    assert.deepEqual(json(path + '.bak'), original);
    if (client === 'cursor') {
      const rules = read(join(paths.cwd, '.cursor', 'rules', 'notion-memory.mdc'));
      assert.match(rules, /alwaysApply: true/);
      assert.match(rules, /<!-- notion-agent-memory:end -->/);
    }
    assert.match(await runConnect([...flags, '--apply'], paths), /Already configured/);
    assert.ok(!existsSync(path + '.bak.1'));
  });
}

test('all --project installs only workspace configurations and rejects malformed files before any writes', async (t) => {
  const paths = fixture(t);
  const path = join(paths.cwd, '.cursor', 'mcp.json');
  save(path, 'BROKEN: private fixture contents');
  await assert.rejects(
    runConnect(['all', '--apply', '--project'], paths),
    (error) => error.message.includes(path) && !error.message.includes('private fixture'),
  );
  assert.ok(!existsSync(join(paths.cwd, '.mcp.json')));
  assert.equal(read(path), 'BROKEN: private fixture contents');
  save(path, {});
  await runConnect(['all', '--apply', '--project', '--no-hooks'], paths);
  assert.ok(existsSync(join(paths.cwd, '.agents', 'mcp_config.json')));
  assert.ok(existsSync(join(paths.cwd, '.codex', 'config.toml')));
  assert.ok(!existsSync(join(paths.homeDir, '.codeium')));
  assert.ok(!existsSync(join(paths.cwd, '.claude', 'settings.json')));
});

test('CLI connect resolves the real executable, package entry, and isolated home', (t) => {
  const { homeDir, cwd } = fixture(t);
  const local = join(cwd, '.env');
  save(local, 'NOTION_TOKEN=never-print-this');
  const args = ['--', entry, 'connect', 'claude-code', '--no-hooks', '--env-file', local];
  const opts = {
    cwd,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, APPDATA: join(homeDir, 'roaming') },
    encoding: 'utf8',
    windowsHide: true,
  };
  const preview = execFileSync(process.execPath, args, opts);
  assert.doesNotMatch(preview, /never-print-this/);
  const path = join(homeDir, '.claude.json');
  assert.ok(preview.includes(path));
  assert.ok(!existsSync(path));
  execFileSync(process.execPath, [...args, '--apply'], opts);
  assert.deepEqual(json(path).mcpServers[name], {
    command: process.execPath,
    args: [
      '--',
      entry,
      'serve',
      '--transport',
      'stdio',
      '--env-file',
      local,
      '--toolset',
      'memory',
    ],
  });
  // Ordinary project dotenv files coexist with the user-wide setup created by init.
  const configured = join(homeDir, '.notion-agent-memory', '.env');
  save(configured, 'NOTION_TOKEN=private-fixture');
  save(local, 'APP_PORT=8080');
  const fallback = execFileSync(process.execPath, ['--', entry, 'connect', 'codex'], opts);
  assert.ok(fallback.includes(JSON.stringify(configured)));
  assert.doesNotMatch(fallback, /private-fixture/);
});

test('OpenClaw JSON5 inserts into an existing registry without rewriting user comments or other servers', async (t) => {
  const paths = fixture(t);
  const path = join(paths.homeDir, '.openclaw', 'openclaw.json');
  const prefix =
    "\uFEFF{\r\n  // preserved account settings\r\n  port: 0x12,\r\n  mcp: { 'servers': {";
  const suffix = "\r\n    /* sibling */ other: { command: 'do } // stuff', },\r\n  }, },\r\n}\r\n";
  save(path, prefix + suffix);
  const isConnected = () =>
    detectHarnesses(paths).find((row) => row.client === 'openclaw').connected;
  assert.equal(isConnected(), false);
  const args = ['openclaw', '--apply'];
  await runConnect(args, paths);
  const installed = read(path);
  assert.ok(installed.startsWith(prefix));
  assert.ok(installed.endsWith(suffix));
  assert.equal(read(path + '.bak'), prefix + suffix);
  assert.equal(isConnected(), true);
  assert.match(await runConnect(args, paths), /Already configured/);
  assert.equal(read(path), installed);
  assert.ok(!existsSync(path + '.bak.1'));
});

test('OpenClaw JSON5 updates only managed fields and retains comments in old argument lists', async (t) => {
  const paths = fixture(t);
  const path = join(paths.homeDir, '.openclaw', 'openclaw.json');
  const before = `{mcp:{servers:{'notion-agent-memory':{
    'transport': 'streamable-http',
    url: 'https://example.invalid',
    headers: { /* old endpoint metadata */ Header: "fixture" },
    enabled: true, // keep my setting
    args: ['old', /* keep this comment */],
    toolFilter: {include:['memory_*',],}, // keep my filter
  },}},}`;
  save(path, before);
  await runConnect(['openclaw', '--apply', '--toolset', 'minimal'], paths);
  const installed = read(path);
  for (const fragment of [
    '/* old endpoint metadata */',
    '/* keep this comment */',
    'enabled: true, // keep my setting',
    "toolFilter: {include:['memory_*',],}, // keep my filter",
  ])
    assert.ok(installed.includes(fragment));
  const db = new DatabaseSync(':memory:');
  try {
    const config = JSON.parse(db.prepare('select json(?) as data').get(installed).data);
    assert.deepEqual(config.mcp.servers[name], {
      transport: 'stdio',
      command: process.execPath,
      args: [
        '--',
        entry,
        'serve',
        '--transport',
        'stdio',
        '--env-file',
        join(paths.homeDir, '.notion-agent-memory', '.env'),
        '--toolset',
        'minimal',
      ],
      enabled: true,
      toolFilter: { include: ['memory_*'] },
    });
  } finally {
    db.close();
  }
  assert.equal(read(path + '.bak'), before);
  assert.match(
    await runConnect(['openclaw', '--apply', '--toolset', 'minimal'], paths),
    /Already configured/,
  );
  const malformed = '{mcp: {}, mcp: {servers: {}},}';
  save(path, malformed);
  await assert.rejects(runConnect(['openclaw', '--apply'], paths), /duplicate/);
  assert.equal(read(path), malformed);
});
