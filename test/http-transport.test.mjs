import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { loadHttpConfig } from '../dist/transports/http-config.js';
import { startHttpDaemon } from '../dist/transports/http-server.js';

const config = loadHttpConfig({
  KB_TRANSPORT: 'http',
  KB_HTTP_AUTH_TOKEN: 'test-fixture-credential',
});
const auth = { Authorization: 'Bearer ' + config.httpAuthToken };
const mcpFactory = () => {
  const server = new McpServer({ name: 'http-test', version: '1' });
  server.registerTool(
    'echo',
    { inputSchema: z.strictObject({ text: z.string() }) },
    ({ text }) => ({
      content: [{ type: 'text', text }],
    }),
  );
  return server;
};

async function daemon(t, routes = {}, settings = {}) {
  const app = await startHttpDaemon(
    { ...config, httpPort: 0, ...settings },
    { mcpFactory, ...routes },
  );
  t.after(() => app.close());
  return { base: 'http://127.0.0.1:' + app.server.address().port, app };
}

test('HTTP configuration fails closed and validates the canonical proxy origin', () => {
  assert.deepEqual(loadHttpConfig({ KB_HTTP_PORT: 'invalid' }), { transport: 'stdio' });
  assert.equal(config.httpHost, '127.0.0.1');
  assert.equal(config.httpPort, 8787);
  for (const env of [
    {},
    { KB_TRANSPORT: 'https' },
    { KB_HTTP_AUTH_TOKEN: ' ' },
    { KB_HTTP_PORT: '65536' },
    { KB_HTTP_AUTH_TOKEN: config.httpAuthToken, NOTION_TOKEN: config.httpAuthToken },
    { NOTION_WEBHOOK_SECRET: config.httpAuthToken },
    { KB_HTTP_HOST: 'host/path' },
    { KB_HTTP_PUBLIC_ORIGIN: 'http://kb.example.org' },
    { KB_HTTP_PUBLIC_ORIGIN: 'https://kb.example.org/example' },
    { KB_HTTP_PUBLIC_ORIGIN: 'https://operator@kb.example.org' },
  ]) {
    const base = Object.keys(env).length ? { KB_HTTP_AUTH_TOKEN: config.httpAuthToken } : {};
    assert.throws(
      () => loadHttpConfig({ ...base, KB_TRANSPORT: 'http', ...env }),
      (err) => err instanceof Error && !err.message.includes(config.httpAuthToken),
    );
  }
  const proxy = loadHttpConfig({
    KB_TRANSPORT: 'http',
    KB_HTTP_AUTH_TOKEN: 'other',
    KB_HTTP_HOST: '[::1]',
    KB_HTTP_PUBLIC_ORIGIN: 'https://KB.example.org:443/',
  });
  assert.equal(proxy.httpPublicOrigin, 'https://kb.example.org');
  assert.equal(proxy.httpHost, '::1');
});

function probe(base, headers) {
  return new Promise((resolve, reject) => {
    const req = request(base + '/healthz', { headers }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('only the bound address or configured TLS proxy authority and origin are trusted', async (t) => {
  const { base } = await daemon(t, {}, { httpPublicOrigin: 'https://knowledge.example.org' });
  assert.equal(await probe(base, { origin: base }), 200);
  assert.equal(
    await probe(base, { host: 'knowledge.example.org', origin: 'https://knowledge.example.org' }),
    200,
  );
  assert.equal(await probe(base, { host: 'knowledge.example.org:443' }), 200);
  assert.equal(await probe(base, { origin: 'https://unknown.example.org' }), 403);
  assert.equal(
    await probe(base, { host: 'unknown.example.org', 'x-forwarded-host': 'knowledge.example.org' }),
    403,
  );
  assert.equal(await probe(base, { host: 'knowledge.example.org:8443' }), 403);
  assert.equal(await probe(base, { origin: 'null' }), 403);
});

test('stateless MCP dispatches modern JSON and legacy SSE concurrently with the same RPC id', async (t) => {
  const { base, app } = await daemon(t);
  const method = 'tools/call';
  const legacy = '2025-11-25';
  const modern = '2026-07-28';
  async function echo(text, version) {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'test-http', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        ...auth,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'Mcp-Protocol-Version': version,
        ...(version === modern ? { 'Mcp-Method': method, 'Mcp-Name': 'echo' } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { name: 'echo', arguments: { text }, ...(version === modern ? { _meta } : {}) },
      }),
    });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    const type = response.headers.get('content-type');
    const frame = type.startsWith('text/event-stream')
      ? raw
          .split(/\r?\n/)
          .find((line) => line.startsWith('data:'))
          .slice(5)
      : raw;
    assert.deepEqual(JSON.parse(frame).result?.content, [{ type: 'text', text }], raw);
    return type.split(';')[0];
  }
  assert.deepEqual(await Promise.all([echo('legacy', legacy), echo('modern', modern)]), [
    'text/event-stream',
    'application/json',
  ]);
  const close = app.close();
  assert.equal(app.close(), close);
  await close;
  assert.equal(app.server.listening, false);
});

test('guarded namespaces reject unauthenticated methods and capture enforces limits before persistence', async (t) => {
  const inputs = [];
  const { base } = await daemon(t, {
    capture: async (input) => {
      inputs.push(input);
      throw new Error('private provider details');
    },
  });
  async function status(path, options = {}) {
    const res = await fetch(base + path, options);
    return {
      status: res.status,
      body: await res.text(),
      challenge: res.headers.get('www-authenticate'),
    };
  }
  for (const path of ['/mcp', '/api', '/api/v1/future']) {
    const response = await status(path, { method: 'DELETE' });
    assert.equal(response.status, 401);
    assert.match(response.challenge, /^Bearer/);
  }
  assert.equal((await status('/api/v1/future', { headers: auth })).status, 404);
  const capture = (body, contentType = 'application/json') =>
    status('/api/v1/capture', {
      method: 'POST',
      headers: { ...auth, 'content-type': contentType },
      body,
    });
  assert.equal((await capture('{}', 'text/plain')).status, 415);
  for (const body of ['{', Buffer.from([0xff]), '{}'])
    assert.equal((await capture(body)).status, 400);
  assert.equal((await capture('a'.repeat(1024 * 1024 + 1))).status, 413);
  assert.equal(inputs.length, 0);
  const failure = await capture(JSON.stringify({ operation_id: randomUUID(), title: 'Valid' }));
  assert.equal(failure.status, 502);
  assert.ok(!failure.body.includes('private provider details'));
  assert.equal(inputs.length, 1);
});

test('shutdown drains a capture already accepted and stops listening for new work', async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { base, app } = await daemon(t, {
    capture: async ({ operation_id }) => {
      started.resolve();
      await finish.promise;
      return { operation_id };
    },
  });
  const operation_id = randomUUID();
  const pending = fetch(base + '/api/v1/capture', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation_id, title: 'In flight' }),
  });
  await started.promise;
  const stopping = app.close();
  assert.equal(app.server.listening, false);
  finish.resolve();
  const receipt = await pending;
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { operation_id });
  await stopping;
});
