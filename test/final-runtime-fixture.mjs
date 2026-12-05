import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './subprocess-env.mjs';
import { png, wav } from './perception-runtime-fixture.mjs';

export const rich = (s) => [{ type: 'text', text: { content: s }, plain_text: s }];
export const stdioMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'final-runtime', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const list = (results) => ({ object: 'list', results, has_more: false, next_cursor: null });

function unpack(response) {
  if (response.error || response.result?.isError)
    throw new Error(response.error?.message ?? response.result.content[0].text);
  return JSON.parse(response.result.content[0].text);
}

async function readRpc(res) {
  const wire = await res.text();
  assert.equal(res.status, 200, wire);
  const data = wire
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .at(-1);
  return JSON.parse(data ? data.slice(5).trim() : wire);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export async function finalFixture(t, { properties = {}, memoryChat, video } = {}) {
  const columns = { Name: 'title', Scope: 'rich_text', Tags: 'multi_select', ...properties };
  const dir = await mkdtemp(join(tmpdir(), 'kb-final-runtime-'));
  const sources = [randomUUID(), randomUUID()];
  const actors = {
    person: { object: 'user', type: 'person', id: randomUUID() },
    bot: { object: 'user', type: 'bot', id: randomUUID() },
  };
  const pages = new Map(),
    blocks = new Map();
  const calls = {
    creates: 0,
    sourceQueries: 0,
    embeddings: [],
    reranks: [],
    vision: 0,
    asr: 0,
    writes: [],
    chats: [],
  };
  const faults = { embeddings: false, rerank: false, pageReads: false, sourceQueries: false };
  const errors = [];
  let tick = 0;
  const time = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString();
  function page(title, source = sources[0], scope = 'project') {
    const p = {
      id: randomUUID(),
      object: 'page',
      in_trash: false,
      created_by: actors.person,
      last_edited_by: actors.person,
      last_edited_time: time(),
      parent: { type: 'data_source_id', data_source_id: source },
      properties: {
        Name: { type: 'title', title: rich(title) },
        Scope: { type: 'rich_text', rich_text: rich(scope) },
        Tags: { type: 'multi_select', multi_select: [] },
      },
    };
    p.url = 'https://www.notion.so/' + p.id.replaceAll('-', '');
    pages.set(p.id, p);
    return p;
  }
  function append(parent, raw) {
    const b = {
      ...structuredClone(raw),
      id: randomUUID(),
      object: 'block',
      last_edited_time: time(),
      has_children: false,
      parent: pages.has(parent.id)
        ? { type: 'page_id', page_id: parent.id }
        : { type: 'block_id', block_id: parent.id },
    };
    blocks.set(b.id, b);
    const nested = b[b.type].children ?? [];
    delete b[b.type].children;
    for (const child of nested) append(b, child);
    if (blocks.has(parent.id)) parent.has_children = true;
    return b;
  }
  const vector = (s) =>
    /orthogonal|turbopump|cavitation|surge|quiescentrotor/i.test(s)
      ? [1, 0, 0]
      : /competing|companion/i.test(s)
        ? [0.8, 0.6, 0]
        : [0, 0, 1];
  const server = createServer(async (req, res) => {
    const reply = (status, payload) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (path === '/media/chart') {
        res.writeHead(200, { 'content-type': 'image/png' }).end(png);
        return;
      }
      if (path === '/media/meeting') {
        res.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
        return;
      }
      if (path === '/media/film' && video) {
        res.writeHead(200, { 'content-type': 'video/mp4' }).end(video);
        return;
      }
      const parts = [];
      for await (const bytes of req) parts.push(bytes);
      if (path === '/v1/audio/transcriptions') {
        assert.equal(req.headers.authorization, 'Bearer fixture-asr');
        const form = await new Response(Buffer.concat(parts), {
          headers: { 'content-type': req.headers['content-type'] },
        }).formData();
        assert.equal(form.get('model'), 'fixture-whisper');
        assert.ok(wav.equals(Buffer.from(await form.get('file').arrayBuffer())));
        const text = 'We decided to publish a rollback checklist before releases.';
        calls.asr++;
        return reply(200, {
          text,
          segments: [{ start: 134, end: 167, speaker: 'Release lead', text }],
        });
      }
      const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
      if (path === '/v1/embeddings') {
        assert.equal(req.headers.authorization, 'Bearer fixture-embed');
        assert.equal(body.model, 'test-vectors');
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        calls.embeddings.push(inputs);
        if (faults.embeddings) return reply(503, { error: 'fixture unavailable' });
        return reply(200, {
          object: 'list',
          model: body.model,
          data: inputs.map((s, index) => ({ index, embedding: vector(s) })).reverse(),
        });
      }
      if (path === '/v1/rerank') {
        assert.equal(req.headers.authorization, 'Bearer fixture-rerank');
        assert.equal(body.model, 'test-ranker');
        calls.reranks.push(body);
        if (faults.rerank) return reply(503, { error: 'fixture unavailable' });
        const results = body.documents
          .map((s, index) => ({ index, relevance_score: /turbopump/i.test(s) ? 0.99 : 0.1 }))
          .sort((a, b) => b.relevance_score - a.relevance_score);
        return reply(200, { results: results.slice(0, body.top_n) });
      }
      if (path === '/v1/chat/completions') {
        assert.equal(req.headers.authorization, 'Bearer fixture-vlm');
        if (body.model === 'cognitive-fixture') {
          assert.ok(memoryChat, 'unexpected cognitive model request');
          calls.chats.push(body);
          return reply(200, {
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: JSON.stringify(await memoryChat(body)) },
              },
            ],
          });
        }
        calls.vision++;
        return reply(200, {
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  summary: 'Engineering figure',
                  ocr_text: 'Turbopump cavitation control',
                  description: 'Check valve at the impeller.',
                  tags: ['mechanical'],
                }),
              },
            },
          ],
        });
      }
      assert.equal(req.headers.authorization, 'Bearer fixture-notion');
      const [kind, id, action] = path.slice('/notion/v1/'.length).split('/');
      if (kind === 'users') {
        const user =
          id === 'me' ? actors.bot : Object.values(actors).find((actor) => actor.id === id);
        return reply(user ? 200 : 404, user ?? { code: 'object_not_found' });
      }
      if (['PATCH', 'DELETE'].includes(req.method) || (req.method === 'POST' && kind === 'pages'))
        calls.writes.push({ method: req.method, kind, id, action, body });
      if (kind === 'data_sources' && sources.includes(id)) {
        if (action === 'query') {
          calls.sourceQueries++;
          if (faults.sourceQueries) return reply(403, { message: 'Private fixture diagnostic' });
          return reply(
            200,
            list([...pages.values()].filter((p) => !p.in_trash && p.parent.data_source_id === id)),
          );
        }
        return reply(200, {
          object: 'data_source',
          id,
          properties: Object.fromEntries(
            Object.entries(columns).map(([name, type]) => [
              name,
              { name, type, id: name, [type]: {} },
            ]),
          ),
        });
      }
      if (kind === 'pages' && !id && req.method === 'POST') {
        calls.creates++;
        const p = page('', body.parent.data_source_id);
        p.created_by = p.last_edited_by = actors.bot;
        for (const [name, value] of Object.entries(body.properties))
          p.properties[name] = { id: name, type: columns[name], ...value };
        for (const b of body.children ?? []) append(p, b);
        return reply(200, p);
      }
      if (kind === 'pages' && pages.has(id)) {
        const p = pages.get(id);
        if (req.method === 'PATCH') {
          for (const [name, value] of Object.entries(body.properties ?? {})) {
            assert.ok(columns[name], 'unknown property ' + name);
            p.properties[name] = { id: name, type: columns[name], ...value };
          }
          if (body.in_trash !== undefined) p.in_trash = body.in_trash;
          p.last_edited_time = time();
          p.last_edited_by = actors.bot;
          return reply(200, p);
        }
        return faults.pageReads
          ? reply(503, { error: 'Fixture page temporarily unavailable' })
          : reply(200, p);
      }
      if (kind === 'blocks' && action === 'children') {
        const p = pages.get(id) ?? blocks.get(id);
        if (req.method === 'PATCH' && p) {
          p.last_edited_time = time();
          p.last_edited_by = actors.bot;
          return reply(200, list(body.children.map((b) => append(p, b))));
        }
        return reply(
          200,
          list([...blocks.values()].filter((b) => b.parent[b.parent.type] === id && !b.in_trash)),
        );
      }
      if (kind === 'blocks' && blocks.has(id)) {
        const b = blocks.get(id);
        if (req.method === 'DELETE' || body.archived || body.in_trash) b.in_trash = true;
        if (req.method === 'PATCH' && body[b.type]) Object.assign(b[b.type], body[b.type]);
        if (req.method !== 'GET') {
          let ancestor = b;
          while (ancestor) {
            ancestor.last_edited_time = time();
            ancestor.last_edited_by = actors.bot;
            const parentId = ancestor.parent[ancestor.parent.type];
            ancestor = blocks.get(parentId) ?? pages.get(parentId);
          }
        }
        return reply(200, b);
      }
      throw Error('Unexpected fixture route ' + req.method + ' ' + path);
    } catch (err) {
      errors.push(err);
      reply(500, { error: 'Unexpected fixture request' });
    }
  });
  const origin = 'http://127.0.0.1:' + (await listen(server));
  const token = randomUUID(),
    secret = randomUUID(),
    children = new Set();
  t.after(async () => {
    try {
      for (const stop of children) await stop();
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(errors, []);
  });
  const cache = join(dir, 'cache.sqlite');
  async function launch({
    http = false,
    writes = true,
    models = true,
    extras = false,
    vision = false,
    speech = false,
    memory = false,
    reflection = false,
    toolset,
    staleSeconds,
  } = {}) {
    const env = {
      ...fixtureEnv(),
      NOTION_TOKEN: 'fixture-notion',
      NOTION_DATA_SOURCE_ID: sources[0],
      KB_CACHE_PATH: cache,
      KB_ENABLE_WRITES: String(writes),
      ...(toolset ? { KB_TOOLSET: toolset } : {}),
      ...(staleSeconds !== undefined ? { KB_AUTO_SYNC_STALE_SECONDS: String(staleSeconds) } : {}),
      ...(reflection ? { KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS: '1' } : {}),
      PERCEPTION_TEST_ENDPOINT: origin,
      KB_TRANSPORT: http ? 'http' : 'stdio',
      ...(extras ? { KB_EXTRA_DATA_SOURCE_IDS: sources[1] } : {}),
      ...(models
        ? {
            KB_EMBEDDING_BASE_URL: origin + '/v1',
            KB_EMBEDDING_API_KEY: 'fixture-embed',
            KB_EMBEDDING_MODEL: 'test-vectors',
            KB_EMBEDDING_DIMENSIONS: '3',
            KB_RERANK_BASE_URL: origin + '/v1',
            KB_RERANK_API_KEY: 'fixture-rerank',
            KB_RERANK_MODEL: 'test-ranker',
          }
        : {}),
      ...(vision || memory
        ? {
            KB_AI_API_KEY: 'fixture-vlm',
            KB_AI_BASE_URL: origin + '/v1',
            KB_VLM_MODEL: 'test-vision',
          }
        : {}),
      ...(memory ? { KB_MEMORY_MODEL: 'cognitive-fixture' } : {}),
      ...(speech
        ? {
            KB_ASR_BASE_URL: origin + '/v1',
            KB_ASR_API_KEY: 'fixture-asr',
            KB_ASR_MODEL: 'fixture-whisper',
          }
        : {}),
    };
    let base;
    if (http) {
      const probe = createServer();
      const port = await listen(probe);
      await new Promise((resolve) => probe.close(resolve));
      Object.assign(env, {
        KB_HTTP_HOST: '127.0.0.1',
        KB_HTTP_PORT: String(port),
        KB_HTTP_AUTH_TOKEN: token,
        NOTION_WEBHOOK_SECRET: secret,
      });
      base = 'http://127.0.0.1:' + port;
    }
    const child = spawn(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--import',
        new URL('./perception-runtime-preload.mjs', import.meta.url).href,
        fileURLToPath(new URL('../dist/index.js', import.meta.url)),
      ],
      { env, windowsHide: true, stdio: [http ? 'ignore' : 'pipe', 'pipe', 'pipe'] },
    );
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '',
      id = 0;
    child.stderr.on('data', (s) => (stderr = (stderr + s).slice(-3500)));
    async function stop() {
      if (!children.delete(stop)) return;
      if (http) child.kill();
      else child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 3000);
      try {
        const [code] = await closed;
        if (!http) assert.equal(code, 0, stderr);
      } finally {
        clearTimeout(timeout);
      }
    }
    children.add(stop);
    if (http) {
      const until = Date.now() + 10000;
      while (Date.now() < until) {
        if (child.exitCode !== null) throw Error('HTTP daemon stopped: ' + stderr);
        if (
          await fetch(base + '/healthz').then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        await delay(25);
      }
      assert.equal((await fetch(base + '/healthz')).status, 200, stderr);
    }
    const rpc = async (method, params = {}) => {
      const req = { jsonrpc: '2.0', id: ++id, method, params };
      if (http) {
        return readRpc(
          await fetch(base + '/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              authorization: 'Bearer ' + token,
              'mcp-protocol-version': '2025-11-25',
            },
            body: JSON.stringify(req),
          }),
        );
      }
      child.stdin.write(JSON.stringify(req) + '\n');
      for (;;) {
        const msg = await lines.next();
        assert.ok(!msg.done, stderr);
        const value = JSON.parse(msg.value);
        if (value.id === req.id) return value;
      }
    };
    const call = async (name, args = {}) =>
      unpack(
        await rpc('tools/call', { name, arguments: args, ...(http ? {} : { _meta: stdioMeta }) }),
      );
    return { base, rpc, call, stop };
  }
  return {
    launch,
    origin,
    page,
    append,
    pages,
    blocks,
    sources,
    actors,
    cache,
    token,
    secret,
    calls,
    faults,
    time,
  };
}
