import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DefinitiveWriteError, OperationConflictError } from '../dist/domain/types.js';
import { MemoryReviewRequiredError } from '../dist/service/memory-lifecycle.js';
import { createMcpServer } from '../dist/mcp/server.js';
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

test('memory REST uses strict MCP schemas, scoped write permission and bearer authentication on every route', async (t) => {
  const observed = [];
  const memory = Object.fromEntries(
    ['bootstrap', 'recall', 'remember'].map((method) => [
      method,
      (input) => {
        observed.push(method);
        return { method, input };
      },
    ]),
  );
  const enabled = await daemon(t, { memory, enableMemoryWrites: true });
  const readonly = await daemon(t, { memory });
  const update = { text: 'Memory fact', operation_id: randomUUID(), memory_tier: 'semantic' };
  async function call(base, method, input, headers = auth) {
    const result = await fetch(base + '/api/v1/memory/' + method, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await result.text();
    return { status: result.status, body: body && JSON.parse(body) };
  }
  for (const [method, input] of [
    ['bootstrap', { max_tokens: 8, context_query: 'deploy' }],
    [
      'recall',
      {
        query: 'memory',
        tiers: ['core'],
        context_query: 'deploy',
        detail_level: 'auto_budget',
        max_tokens: 512,
      },
    ],
    ['remember', update],
  ]) {
    assert.equal((await call(enabled.base, method, input, {})).status, 401);
    assert.deepEqual(await call(enabled.base, method, input), {
      status: 200,
      body: { method, input },
    });
    assert.equal(
      (await call(enabled.base, method, { ...input, unknown_key: 'invalid' })).status,
      400,
    );
  }
  assert.equal((await call(readonly.base, 'remember', update)).status, 403);
  assert.equal(
    (await call(readonly.base, 'recall', { query: 'memory', reinforce: false })).status,
    200,
  );
  for (const [method, input] of [
    ['bootstrap', { max_tokens: 0 }],
    ['bootstrap', { context_query: ' ' }],
    ['recall', { query: ' ', tiers: [] }],
    ['recall', { query: 'test', context_query: 'x'.repeat(2049) }],
    ['recall', { query: 'test', detail_level: 'l3' }],
    ['recall', { query: 'test', max_tokens: 0 }],
    ['recall', { query: 'q', as_of_iso: '2026-11-29T00:00:00' }],
    ['remember', { ...update, importance: 1.1 }],
    ['remember', { ...update, media_url: 'https://example.org/temporary?signature=expired' }],
    ['remember', { ...update, epistemic_status: 'archived' }],
    ['remember', { ...update, resolution: 'supersede' }],
    ['remember', { ...update, target_page_id: randomUUID() }],
    ['remember', { ...update, asset_id: 'asset-ref', media_url: 'https://example.org/media' }],
  ])
    assert.equal((await call(enabled.base, method, input)).status, 400);
  assert.deepEqual(observed, ['bootstrap', 'recall', 'remember', 'recall']);
  const predecessor = randomUUID(),
    replacement = randomUUID();
  const review = await daemon(t, {
    memory: {
      ...memory,
      remember() {
        throw new MemoryReviewRequiredError(predecessor, replacement);
      },
    },
    enableMemoryWrites: true,
  });
  const partial = await call(review.base, 'remember', update);
  assert.equal(partial.status, 409);
  assert.deepEqual(
    [partial.body.code, partial.body.predecessor_page_id, partial.body.replacement_page_id],
    ['memory_review_required', predecessor, replacement],
  );
  for (const [error, code] of [
    [new DefinitiveWriteError('private upstream detail'), 422],
    [new OperationConflictError('private upstream detail'), 409],
    [new z.ZodError([{ code: 'custom', path: [], message: 'private upstream detail' }]), 502],
  ]) {
    const failing = await daemon(t, {
      memory: {
        ...memory,
        remember() {
          throw error;
        },
      },
      enableMemoryWrites: true,
    });
    const result = await call(failing.base, 'remember', update);
    assert.equal(result.status, code);
    assert.doesNotMatch(result.body.error, /private upstream detail/);
  }
});

test('memory MCP enforces the same resolution and write gates before calling lifecycle methods', async (t) => {
  const calls = [];
  const pixel =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9eAbkAAAAASUVORK5CYII=';
  const memory = {
    expand() {
      calls.push('expand');
      return {
        content: [
          { type: 'text', text: '{"detail_level":"l2"}' },
          { type: 'image', data: pixel, mimeType: 'image/png' },
        ],
      };
    },
    armTrigger(input) {
      calls.push('arm');
      return input;
    },
    remember(input) {
      calls.push('remember');
      return input;
    },
    supersede(input) {
      calls.push('supersede');
      return input;
    },
    consolidateMemories(input) {
      calls.push('consolidate');
      return input;
    },
  };
  const writable = await daemon(t, { mcpFactory: () => createMcpServer({}, true, memory) });
  const readonly = await daemon(t, { mcpFactory: () => createMcpServer({}, false, memory) });
  async function rpc(base, name, args) {
    const version = '2026-07-28';
    const method = 'tools/call';
    const result = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        ...auth,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'Mcp-Protocol-Version': version,
        'Mcp-Method': method,
        'Mcp-Name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': { name: 'agent', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const body = await result.json();
    return body;
  }
  const observation = {
    operation_id: randomUUID(),
    text: 'Updated default',
    resolution: 'merge',
    target_page_id: randomUUID(),
  };
  const commit = { dry_run: false, operation_id: randomUUID() };
  const reminder = {
    operation_id: randomUUID(),
    trigger_kind: 'semantic_context',
    condition_text: 'release',
    action_payload: { text: 'Check the approved build profile' },
  };
  for (const [base, name, args] of [
    [writable.base, 'memory_remember', { ...observation, auto_reconcile: true }],
    [writable.base, 'memory_consolidate', { dry_run: false }],
    [readonly.base, 'memory_consolidate', commit],
    [readonly.base, 'memory_remember', observation],
    [readonly.base, 'memory_arm_trigger', reminder],
    [writable.base, 'memory_arm_trigger', { ...reminder, condition_text: ' ' }],
    [writable.base, 'memory_arm_trigger', { ...reminder, trigger_kind: 'time_window' }],
    [writable.base, 'memory_arm_trigger', { ...reminder, action_payload: '字'.repeat(1400) }],
    [readonly.base, 'memory_expand', { include_visual_base64: true }],
    [readonly.base, 'memory_expand', { chunk_ids: ['a', 'a'] }],
  ]) {
    const response = await rpc(base, name, args);
    assert.ok(response.error || response.result?.isError, JSON.stringify(response));
  }
  for (const [base, name, args] of [
    [writable.base, 'memory_remember', observation],
    [
      writable.base,
      'memory_supersede',
      { operation_id: randomUUID(), text: 'Replacement', old_page_id: observation.target_page_id },
    ],
    [readonly.base, 'memory_consolidate', { dry_run: true }],
    [writable.base, 'memory_consolidate', commit],
    [writable.base, 'memory_arm_trigger', reminder],
  ]) {
    const response = await rpc(base, name, args);
    assert.ok(!response.error && !response.result?.isError, JSON.stringify(response));
    assert.deepEqual(JSON.parse(response.result.content[0].text), args);
  }
  const image = await rpc(readonly.base, 'memory_expand', {
    chunk_ids: ['diagram:1'],
    include_visual_base64: true,
  });
  assert.deepEqual(image.result?.content, [
    { type: 'text', text: '{"detail_level":"l2"}' },
    { type: 'image', data: pixel, mimeType: 'image/png' },
  ]);
  assert.deepEqual(calls, ['remember', 'supersede', 'consolidate', 'consolidate', 'arm', 'expand']);
});
