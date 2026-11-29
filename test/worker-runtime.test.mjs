import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './subprocess-env.mjs';

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function until(predicate, child) {
  const end = Date.now() + 6000;
  do {
    if (child.exitCode !== null) throw Error('Worker exited before completing its job');
    if (await predicate()) return;
    await delay(20);
  } while (Date.now() < end);
  throw Error('Timed out waiting for the worker');
}

test('standalone webhook worker processes a persisted event without MCP stdin or polling', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-worker-'));
  const cache = join(dir, 'test.sqlite');
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port + '/webhooks/notion';
  const source = randomUUID(),
    secret = randomUUID();
  const child = spawn(
    process.execPath,
    [
      '--import',
      new URL('./mcp-notion.mjs', import.meta.url).href,
      fileURLToPath(new URL('../dist/index.js', import.meta.url)),
      '--sync-worker',
    ],
    {
      env: {
        ...fixtureEnv(),
        NOTION_TOKEN: 'fixture',
        NOTION_DATA_SOURCE_ID: source,
        NOTION_ROOT_ID: '',
        KB_EXTRA_DATA_SOURCE_IDS: '',
        KB_ENABLE_WRITES: 'false',
        KB_BACKGROUND_SYNC_INTERVAL_SECONDS: '0',
        KB_CACHE_PATH: cache,
        KB_WEBHOOK_PORT: String(port),
        KB_WEBHOOK_VERIFICATION_FILE: '',
        NOTION_WEBHOOK_SECRET: secret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const closed = once(child, 'close');
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (b) => {
      output += b.toString();
    });
  let db;
  t.after(async () => {
    db?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  await until(async () => {
    try {
      return (await fetch(url)).status === 405;
    } catch {
      return false;
    }
  }, child);
  const body = JSON.stringify({
    id: randomUUID(),
    type: 'page.properties_updated',
    entity: { type: 'page', id: randomUUID() },
    data: { parent: { type: 'data_source', id: source } },
  });
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  const post = () =>
    fetch(url, { method: 'POST', body, headers: { 'x-notion-signature': signature } });
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  db = new DatabaseSync(cache, { readOnly: true });
  await until(
    () => db.prepare("SELECT count(*) AS n FROM sync_jobs WHERE status='completed'").get().n === 1,
    child,
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_jobs').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_webhook_events').get().n, 1);
  assert.ok(!output.includes(secret));
});
