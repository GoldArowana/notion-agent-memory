import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

function harness(t) {
  const child = spawn(process.execPath, ['dist/index.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH },
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let diagnostic = '';
  child.stderr.on('data', (chunk) => {
    diagnostic += chunk;
  });
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
      pending.delete(message.id);
    } catch (error) {
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    }
  });
  child.on('error', (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  child.on('exit', (code) => {
    for (const waiter of pending.values())
      waiter.reject(new Error(`Early exit ${code}: ${diagnostic}`));
    pending.clear();
  });
  t.after(() => {
    lines.close();
    child.kill();
  });
  return {
    request(id, method, params = {}) {
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

test(
  'stdio negotiates MCP and advertises only the initialized scaffold',
  { timeout: 8000 },
  async (t) => {
    const rpc = harness(t);
    const reply = await rpc.request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'initialization-test', version: '1.0.0' },
    });
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.result.serverInfo, { name: 'notion-memory-mcp', version: '0.3.3' });
    assert.equal(typeof reply.result.protocolVersion, 'string');
    assert.ok(reply.result.capabilities.tools);
    rpc.notify('notifications/initialized');
    const ping = await rpc.request(2, 'ping');
    assert.deepEqual(ping.result, {});
    const list = await rpc.request(3, 'tools/list');
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
      'archive_memory',
      'create_memory',
      'get_memory',
      'memory_status',
      'refresh_memory',
      'revise_memory',
      'search_memory',
    ]);
    const status = await rpc.request(4, 'tools/call', { name: 'memory_status', arguments: {} });
    assert.equal(JSON.parse(status.result.content[0].text).configured, false);
    assert.equal(JSON.parse(status.result.content[0].text).runtimePatch, '20261123.1');
    const missing = await rpc.request(5, 'tools/call', {
      name: 'search_memory',
      arguments: { query: '中文' },
    });
    assert.equal(missing.result.isError, true);
    assert.equal(JSON.parse(missing.result.content[0].text).error.code, 'CONFIG');
    const invalid = await rpc.request(6, 'tools/call', {
      name: 'get_memory',
      arguments: { id: 'https://notion.so/arbitrary' },
    });
    assert.ok(invalid.error || invalid.result?.isError);
  },
);

test('unimplemented Notion operations are not silently accepted', { timeout: 8000 }, async (t) => {
  const rpc = harness(t);
  await rpc.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'initialization-test', version: '1.0.0' },
  });
  rpc.notify('notifications/initialized');
  const reply = await rpc.request(2, 'notion/read', { pageId: 'synthetic-page' });
  assert.equal(reply.error.code, -32601);
  assert.equal(reply.result, undefined);
});
