import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runConnect } from '../dist/cli/connect.js';
import { runContext } from '../dist/cli/context.js';
import { discoverEnvFile, loadCliEnv } from '../dist/cli/env.js';

const sourceId = '2f780868-3e28-44cc-96f6-c79ea32b3752';

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cli-env-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const homeDir = join(dir, 'home');
  const cwd = join(dir, 'repo');
  const local = join(cwd, '.env');
  const user = join(homeDir, '.notion-agent-memory', '.env');
  const cache = join(homeDir, 'cache.sqlite');
  await mkdir(dirname(user), { recursive: true });
  await mkdir(cwd);
  await writeFile(
    user,
    [
      'NOTION_TOKEN=fixture-user',
      'NOTION_DATA_SOURCE_ID=' + sourceId,
      'KB_CACHE_PATH=' + cache,
    ].join('\n'),
  );
  return { cwd, homeDir, local, user, cache, env: {} };
}

test('connect and context select the configured home env when the project has blank placeholders', async (t) => {
  const f = await files(t);
  const projectCache = join(f.cwd, 'placeholder.sqlite');
  await writeFile(f.local, 'NOTION_TOKEN=\nNOTION_DATA_SOURCE_ID=\nKB_CACHE_PATH=' + projectCache);
  await runConnect(['claude-code', '--project', '--apply', '--no-hooks'], f);
  const mcp = JSON.parse(await readFile(join(f.cwd, '.mcp.json'), 'utf8'));
  const args = mcp.mcpServers['notion-agent-memory'].args;
  assert.ok(args.includes('--env-file'));
  assert.equal(args[args.indexOf('--env-file') + 1], f.user);

  const context = JSON.parse(await runContext(['--format', 'json'], f));
  assert.deepEqual(context.global_core, []);
  assert.equal(existsSync(f.cache), true);
  assert.equal(existsSync(projectCache), false);
  const explicit = loadCliEnv({ ...f, envFile: '.env' });
  assert.equal(explicit.envFile, f.local);
  assert.equal(explicit.env.NOTION_TOKEN, '');
});

test('project discovery checks both credentials for a server profile and only the token for credential lookup', async (t) => {
  const f = await files(t);
  await writeFile(f.local, 'NOTION_TOKEN="  "\nNOTION_DATA_SOURCE_ID=' + sourceId);
  assert.equal(discoverEnvFile(f), f.user);
  assert.equal(discoverEnvFile({ ...f, fallback: 'missing-token' }), f.user);

  await writeFile(f.local, 'NOTION_TOKEN=fixture-project\nNOTION_DATA_SOURCE_ID="  "');
  assert.equal(discoverEnvFile(f), f.user);
  assert.equal(discoverEnvFile({ ...f, fallback: 'missing-token' }), f.local);

  await writeFile(f.local, 'NOTION_TOKEN=fixture-project\nNOTION_DATA_SOURCE_ID=' + sourceId);
  assert.equal(discoverEnvFile(f), f.local);
});
