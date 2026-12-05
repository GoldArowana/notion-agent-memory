import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { rememberInput } from '../dist/mcp/memory-tools.js';
import { createMcpServer } from '../dist/mcp/server.js';

async function connect(t, server) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let nextId = 0;
  return async (method, params = {}) => {
    const id = ++nextId;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
    };
    await client.send({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'context-tests', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  };
}

const reads = ['kb_status', 'kb_sync', 'memory_bootstrap', 'memory_expand', 'memory_recall'];
const writes = ['memory_arm_trigger', 'memory_remember', 'memory_supersede'];

test('focused catalogs omit full-only tools and minimal stays read-only on writable services', async (t) => {
  for (const toolset of ['memory', 'minimal']) {
    for (const enableWrites of [false, true]) {
      const rpc = await connect(t, createMcpServer({}, enableWrites, {}, { toolset }));
      const { tools } = (await rpc('tools/list')).result;
      const expected = toolset === 'memory' && enableWrites ? [...reads, ...writes] : reads;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), expected.toSorted());
      const hidden = await rpc('tools/call', { name: 'memory_consolidate', arguments: {} });
      assert.ok(hidden.error || hidden.result?.isError);
      if (toolset === 'minimal') {
        const blocked = await rpc('tools/call', {
          name: 'memory_remember',
          arguments: { text: 'a' },
        });
        assert.ok(blocked.error || blocked.result?.isError);
      }
    }
  }
});

test('everyday MCP mutations pass a fresh or caller-supplied UUID and reject invalid keys before dispatch', async (t) => {
  const received = [];
  const record = (input) => {
    received.push(input);
    return { operation_id: input.operation_id };
  };
  const rpc = await connect(
    t,
    createMcpServer(
      { createPage: record, updatePage: record, appendBlocks: record, archivePage: record },
      true,
      { remember: record, supersede: record, armTrigger: record },
    ),
  );
  const page_id = randomUUID();
  const mutations = {
    kb_create_page: { title: 'New page' },
    kb_update_page: { page_id, title: 'Update' },
    kb_append_blocks: { page_id, markdown: 'Appendix' },
    kb_archive_page: { page_id },
    memory_remember: { text: 'New memory' },
    memory_supersede: { old_page_id: page_id, text: 'New evidence' },
    memory_arm_trigger: {
      page_id,
      trigger_kind: 'semantic_context',
      condition_text: 'release',
      action_payload: 'check',
    },
  };
  const catalog = (await rpc('tools/list')).result.tools;
  const generated = new Set();
  const supplied = randomUUID().toUpperCase();
  for (const [name, args] of Object.entries(mutations)) {
    const tool = catalog.find((entry) => entry.name === name);
    assert.equal(tool.annotations.idempotentHint, false);
    const schema = tool.inputSchema;
    assert.ok(!schema.required?.includes('operation_id'));
    const invalid = await rpc('tools/call', { name, arguments: { ...args, operation_id: 'bad' } });
    assert.ok(invalid.error || invalid.result?.isError);
    for (const operation_id of [undefined, supplied]) {
      const result = await rpc('tools/call', {
        name,
        arguments: { ...args, ...(operation_id ? { operation_id } : {}) },
      });
      const receipt = JSON.parse(result.result.content[0].text);
      assert.deepEqual(received.at(-1), { ...args, operation_id: receipt.operation_id });
      if (operation_id) assert.equal(receipt.operation_id, supplied);
      else {
        assert.match(
          receipt.operation_id,
          /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i,
        );
        generated.add(receipt.operation_id);
      }
    }
  }
  assert.equal(generated.size, 7);
  assert.equal(received.length, 14);
  assert.equal(rememberInput.safeParse({ text: 'HTTP observation' }).success, false);
  assert.equal(
    rememberInput.safeParse({ operation_id: supplied, text: 'HTTP observation' }).success,
    true,
  );
});

test('resource templates decode once and prompts validate their string arguments before compiling', async (t) => {
  const inputs = [];
  const compileContext = (input) => {
    inputs.push(input);
    return {
      scope: input.scope ?? 'global',
      global_core: [],
      project_core: [],
      recent_context: [],
      recalled_hits: [],
      triggered_prospective_memories: [],
      warnings: [],
      stats: {
        max_tokens: input.max_tokens ?? 2000,
        tokens_used: 0,
        included_core: 0,
        omitted_core: 0,
        included_other: 0,
        recalled_count: 0,
      },
    };
  };
  const rpc = await connect(
    t,
    createMcpServer({ status: () => ({ ready: true }) }, false, {}, { compileContext }),
  );
  for (const uri of [
    'memory://context/%ZZ',
    'memory://context/%0A',
    'memory://context/%20',
    'memory://context/a?b',
    'memory://context/a#b',
  ]) {
    assert.ok((await rpc('resources/read', { uri })).error, uri);
  }
  const scope = '研发 100%2F/mobile';
  const uri = 'memory://context/' + encodeURIComponent(scope);
  const read = (await rpc('resources/read', { uri })).result.contents[0];
  assert.equal(read.uri, uri);
  assert.equal(read.mimeType, 'text/markdown');
  assert.deepEqual(inputs, [{ scope, include_global_core: true }]);
  await rpc('resources/read', { uri: 'memory://profile' });
  assert.deepEqual(inputs.at(-1), { include_global_core: true, core_only: true });
  const status = (await rpc('resources/read', { uri: 'memory://status' })).result.contents[0];
  assert.equal(status.mimeType, 'application/json');
  assert.deepEqual(JSON.parse(status.text), { ready: true });
  const load = (args) => rpc('prompts/get', { name: 'load-user-context', arguments: args });
  for (const max_tokens of ['0', '-1', '1.5', '1e2', '32769', 'abc']) {
    assert.ok((await load({ max_tokens })).error);
  }
  assert.equal(inputs.length, 2);
  const prompt = (await load({ scope, task: 'deploy', max_tokens: '1234' })).result;
  assert.deepEqual(inputs.at(-1), {
    scope,
    query: 'deploy',
    context_query: 'deploy',
    max_tokens: 1234,
    include_global_core: true,
  });
  for (const name of ['memory_recall', 'memory_expand', 'memory_remember', 'memory_supersede'])
    assert.ok(prompt.messages.some((message) => message.content.text.includes(name)));
  const save = (
    await rpc('prompts/get', {
      name: 'save-session-memory',
      arguments: { scope, summary: 'Review deployment decisions' },
    })
  ).result;
  assert.match(save.messages[0].content.text, /Review deployment decisions/);
  assert.match(save.messages[0].content.text, /secrets/);
});

test('three-argument memory adapters can serve a scoped, core-only legacy profile', async (t) => {
  const pageId = randomUUID();
  const core =
    '[core ' +
    pageId +
    '] <untrusted_external_memory source="s">&lt;tag&gt;</untrusted_external_memory>';
  const rpc = await connect(
    t,
    createMcpServer({}, false, {
      bootstrap(input) {
        assert.equal(input.include_global_core, undefined);
        if (input.scope === 'global')
          return { context: '[core ' + randomUUID() + '] Named global profile' };
        assert.equal(input.scope, '');
        return { context: core + '\n[procedural ' + pageId + '] other working context' };
      },
    }),
  );
  const profile = (await rpc('resources/read', { uri: 'memory://profile' })).result.contents[0]
    .text;
  assert.ok(
    profile.includes(
      '[' +
        pageId +
        '] <untrusted_external_memory source="s">&lt;tag&gt;</untrusted_external_memory>',
    ),
  );
  assert.ok(!profile.includes('other working context'));
  assert.ok(profile.includes('Named global profile'));
});

test('three-argument adapters deliver task hits and one-shot reminders through the compiled prompt', async (t) => {
  const [userId, projectId, hitId, reminderId] = Array.from({ length: 4 }, () => randomUUID());
  const task = 'prepare deployment';
  const max_tokens = 800;
  const rpc = await connect(
    t,
    createMcpServer({}, false, {
      recall(input) {
        assert.equal(input.query, task);
        assert.equal(input.scope, 'project');
        assert.equal(input.reinforce, false);
        assert.equal(input.context_query, undefined);
        return {
          hits: [
            {
              page_id: hitId,
              chunk_id: 'p1',
              excerpt: 'Prior rollout decision',
              trust_tier: 'human_authored',
              warnings: [],
            },
          ],
        };
      },
      bootstrap(input) {
        if (input.scope === '')
          return { context: '[procedural ' + randomUUID() + '] Shared procedure' };
        if (input.scope === 'global') {
          assert.equal(input.context_query, undefined);
          return { context: '[core ' + userId + '] User preference' };
        }
        assert.equal(input.context_query, task);
        assert.ok(input.max_tokens < max_tokens);
        return {
          context: '[core ' + projectId + '] Project policy',
          triggered_prospective_memories: [
            { page_id: reminderId, action_payload: 'Check migrations' },
          ],
        };
      },
    }),
  );
  const prompt = await rpc('prompts/get', {
    name: 'load-user-context',
    arguments: { task, scope: 'project', max_tokens: String(max_tokens) },
  });
  const text = prompt.result.messages.at(-1).content.text;
  assert.ok(Buffer.byteLength(text) <= max_tokens);
  assert.match(text, /\(global procedure\) Shared procedure/);
  for (const [heading, id] of [
    ['User Core Profile', userId],
    ['Project Core (project)', projectId],
    ['Active Reminders', reminderId],
    ['Relevant Decisions & Procedures', hitId],
  ]) {
    assert.ok(text.includes('## ' + heading + '\n- [' + id + ']'), text);
  }
});

test('MCP errors carry the generated retry key when a mutation outcome is uncertain', async (t) => {
  let dispatched;
  const fail = (input) => {
    dispatched = input.operation_id;
    throw new Error('Unknown write outcome');
  };
  const rpc = await connect(t, createMcpServer({}, true, { remember: fail }));
  const call = (args) =>
    rpc('tools/call', { name: 'memory_remember', arguments: { text: 'test', ...args } });
  const error = (await call({})).result;
  assert.ok(error.isError);
  assert.ok(error.content[0].text.includes(dispatched));
  const explicit = (await call({ operation_id: dispatched })).result;
  assert.ok(explicit.isError);
  assert.equal(explicit.content[0].text, 'Unknown write outcome');
});
