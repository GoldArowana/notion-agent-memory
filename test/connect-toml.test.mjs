import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runConnect } from '../dist/cli/connect.js';
import { hasCodexServer, mergeCodexServer } from '../dist/cli/connect-toml.js';

test('quoted Unicode escapes identify the existing server and transport keys', () => {
  const header = '["\\u006dcp_servers"."notion_agent_\\U0000006demory"]';
  const before = header + '\n"\\u0063ommand" = "old" # path\n"\\u0061rgs" = ["old"]\n';
  const server = { command: 'node', args: ['serve'] };
  const after = header + '\n"\\u0063ommand" = "node" # path\n"\\u0061rgs" = ["serve"]\n';
  assert.equal(hasCodexServer(before), true);
  assert.equal(mergeCodexServer(before, server), after);
  assert.equal(mergeCodexServer(after, server), after);
});

test('re-applying the Codex connection updates only command and args and preserves tool policy', async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'codex-policy-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.codex');
  mkdirSync(dir);
  const path = join(dir, 'config.toml');
  const options = { homeDir, cwd: homeDir, entryPath: join(homeDir, 'index.js') };
  const install = () => runConnect(['codex', '--apply'], options);
  await install();
  const installed = readFileSync(path, 'utf8');
  const command = installed.match(/^command = (.+)$/m)[1];
  const args = installed.match(/^args = (.+)$/m)[1];
  const header = '\uFEFF["mcp_servers".notion_agent_memory]   # my local override';
  const policies = [
    '# explicitly disabled on this workstation',
    'enabled = false',
    'disabled_tools = ["memory_remember"]  # read-only sessions',
    'enabled_tools = [',
    '  "memory_recall",',
    ']',
    'startup_timeout_sec = 17',
    'tool_timeout_sec = 21',
    'default_tools_approval_mode = "prompt"',
    'notes = """',
    'args = ["inside a multiline string"]',
    '"""',
    '[mcp_servers.notion_agent_memory.env]',
    "args = 'application setting'",
    '[mcp_servers.notion_memory]',
    "command = 'legacy'",
    '',
  ];
  const original = [
    header,
    "  'command'   = '''outdated",
    "executable'''    # keep command annotation",
    '  "args"= [',
    '    "old #literal",  # note on previous args',
    '  ]   # keep closing annotation',
    ...policies,
  ].join('\r\n');
  writeFileSync(path, original);
  await install();
  const expected = [
    header,
    "  'command'   = " + command + '    # keep command annotation',
    '    # note on previous args',
    '  "args"= ' + args + '   # keep closing annotation',
    ...policies,
  ].join('\r\n');
  assert.equal(readFileSync(path, 'utf8'), expected);
  assert.equal(readFileSync(path + '.bak', 'utf8'), original);
  assert.match(await install(), /Already configured/);
  assert.equal(readFileSync(path, 'utf8'), expected);
  assert.equal(existsSync(path + '.bak.1'), false);
});
