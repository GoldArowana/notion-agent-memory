import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
for (const method of ['eof', 'signal'])
  test(
    `configured process releases cache lock on ${method} without contacting Notion`,
    {
      timeout: 8000,
      skip: method === 'signal' && process.platform === 'win32' && 'Requires POSIX signal delivery',
    },
    async (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'memory-lifecycle-')),
        cache = join(directory, 'cache.sqlite');
      const child = spawn(process.execPath, ['dist/index.js'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          NOTION_TOKEN: 'synthetic-never-sent',
          NOTION_ROOT_ID: '11111111-1111-4111-8111-111111111111',
          NOTION_DATA_SOURCE_ID: '22222222-2222-4222-8222-222222222222',
          MEMORY_CACHE_PATH: cache,
        },
      });
      t.after(() => {
        child.kill('SIGKILL');
        rmSync(directory, { recursive: true, force: true });
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const lines = createInterface({ input: child.stdout });
      t.after(() => lines.close());
      const reply = once(lines, 'line');
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'lifecycle-test', version: '1' },
          },
        }) + '\n',
      );
      assert.equal(JSON.parse((await reply)[0]).id, 1);
      assert.equal(existsSync(cache + '.owner.sqlite'), true);
      const exited = once(child, 'exit');
      if (method === 'eof') child.stdin.end();
      else child.kill('SIGTERM');
      const [code] = await exited;
      assert.equal(code, 0);
      assert.equal(existsSync(cache + '.lock'), false);
      assert.equal(stderr.includes('synthetic-never-sent'), false);
    },
  );
test('invalid startup config fails without leaking its values', { timeout: 8000 }, async () => {
  const child = spawn(process.execPath, ['dist/index.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, NOTION_TOKEN: 'do-not-log-this' },
  });
  let output = '';
  child.stdout.on('data', (c) => {
    output += c;
  });
  child.stderr.on('data', (c) => {
    output += c;
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.equal(output.includes('do-not-log-this'), false);
  assert.match(output, /CONFIG/);
});
