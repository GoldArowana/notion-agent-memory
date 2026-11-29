import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './subprocess-env.mjs';

export const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
// Unsigned 8-bit mono PCM at 8 kHz, with five minutes of silence for the simulated ASR.
export const wav = Buffer.alloc(44 + 300 * 8000, 128);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(8000, 28);
wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);

function twoPagePdf() {
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> >>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page,
    page,
  ];
  let text = '%PDF-1.4\n';
  const offsets = [];
  for (const [i, obj] of objects.entries()) {
    offsets.push(String(text.length).padStart(10, '0') + ' 00000 n \n');
    text += i + 1 + ' 0 obj\n' + obj + '\nendobj\n';
  }
  const start = text.length;
  return Buffer.from(
    text +
      'xref\n0 5\n0000000000 65535 f \n' +
      offsets.join('') +
      'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' +
      start +
      '\n%%EOF\n',
  );
}
const pdf = twoPagePdf();
const media = {
  image: ['image/png', png],
  audio: ['audio/wav', wav],
  pdf: ['application/pdf', pdf],
};
const rich = (text) => [{ type: 'text', plain_text: text, text: { content: text } }];
const list = (results) => ({ object: 'list', results, has_more: false, next_cursor: null });

export async function perceptionFixture(t, modalities) {
  const dir = await mkdtemp(join(tmpdir(), 'notion-perception-'));
  const source = randomUUID(),
    pages = new Map(),
    blocks = new Map(),
    children = new Map();
  const calls = { image: 0, pdf: 0, audio: 0, mutations: 0 };
  const errors = [];
  let tick = 0;
  const time = () => new Date(Date.UTC(2026, 0, 1) + tick * 1000).toISOString();
  function add(parent, raw, after) {
    const block = structuredClone(raw);
    Object.assign(block, {
      object: 'block',
      id: randomUUID(),
      parent: pages.has(parent)
        ? { type: 'page_id', page_id: parent }
        : { type: 'block_id', block_id: parent },
      last_edited_time: time(),
      has_children: false,
    });
    const nested = block[block.type].children ?? [];
    delete block[block.type].children;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).splice(after, 0, block);
    blocks.set(block.id, block);
    if (blocks.has(parent)) blocks.get(parent).has_children = true;
    for (const [i, input] of nested.entries()) add(block.id, input, i);
    return block;
  }
  const assets = modalities.map((type, i) => {
    const page = {
      object: 'page',
      id: randomUUID(),
      parent: { type: 'data_source_id', data_source_id: source },
      properties: { Name: { id: 'title', type: 'title', title: rich('Report ' + i) } },
      in_trash: false,
      last_edited_time: time(),
    };
    pages.set(page.id, page);
    const block = add(
      page.id,
      {
        type,
        [type]: {
          type: 'external',
          external: { url: 'https://media.invalid/' + type },
          caption: rich('Fixture asset'),
        },
      },
      0,
    );
    const following = add(
      page.id,
      { type: 'paragraph', paragraph: { rich_text: rich('Ordinary prose') } },
      1,
    );
    return { page, block, following };
  });
  function change(id) {
    tick++;
    let row = blocks.get(id);
    while (row) {
      row.last_edited_time = time();
      id = row.parent[row.parent.type];
      row = blocks.get(id);
    }
    if (pages.has(id)) pages.get(id).last_edited_time = time();
    calls.mutations++;
  }
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const json = (data) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (path.startsWith('/media/')) {
        const [mime, bytes] = media[path.slice('/media/'.length)];
        res.writeHead(200, { 'content-type': mime }).end(bytes);
        return;
      }
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const bytes = Buffer.concat(parts);
      if (path === '/v1/audio/transcriptions') {
        assert.equal(req.headers.authorization, 'Bearer fixture-asr');
        const form = await new Response(bytes, {
          headers: { 'content-type': req.headers['content-type'] },
        }).formData();
        assert.equal(form.get('model'), 'fixture-asr-model');
        assert.equal(form.get('response_format'), 'verbose_json');
        assert.ok(
          Buffer.from(await form.get('file').arrayBuffer()).equals(wav),
          'ASR must receive the exact mirrored recording',
        );
        calls.audio++;
        const segments = Array.from({ length: 30 }, (_, i) => ({
          start: i * 10,
          end: i * 10 + 10,
          speaker: 'speaker A',
          text:
            i === 22
              ? 'Thrustermeasurement confirms the ignition point.'
              : 'Routine observations record calibration.',
        }));
        return json({ text: segments.map((s) => s.text).join(' '), segments });
      }
      const body = bytes.length ? JSON.parse(bytes) : {};
      if (path === '/v1/chat/completions') {
        assert.equal(req.headers.authorization, 'Bearer fixture-vlm');
        assert.equal(body.model, 'fixture-vision-model');
        const content = body.messages.flatMap((message) =>
          Array.isArray(message.content) ? message.content : [],
        );
        const file = content.find((p) => p.type === 'file');
        let parsed;
        if (file) {
          assert.equal(
            file.file.file_data,
            'data:application/pdf;base64,' + pdf.toString('base64'),
          );
          calls.pdf++;
          parsed = {
            summary: 'Test document',
            tags: ['manual'],
            pages: [
              { page_number: 1, text: 'Introductory valve notes.' },
              {
                page_number: 2,
                text: 'Quartzpressure specifications.',
                visual_note: 'Numbered diagram.',
              },
            ],
          };
        } else {
          assert.equal(
            content.find((p) => p.type === 'image_url')?.image_url?.url,
            'data:image/png;base64,' + png.toString('base64'),
          );
          calls.image++;
          parsed = {
            ocr_text: 'Quartzcontroller calibration',
            description: 'The sensor connects to two redundant switches.',
            summary: 'Control schema revision ' + calls.image,
            tags: ['control'],
          };
        }
        return json({
          choices: [{ message: { role: 'assistant', content: JSON.stringify(parsed) } }],
        });
      }
      assert.equal(req.headers.authorization, 'Bearer fixture-notion');
      if (path === '/notion/v1/data_sources/' + source)
        return json({
          object: 'data_source',
          id: source,
          properties: { Name: { name: 'Name', id: 'title', type: 'title', title: {} } },
        });
      if (path === '/notion/v1/data_sources/' + source + '/query')
        return json(list([...pages.values()].filter((page) => !page.in_trash)));
      const [, kind, id, action] = path.slice('/notion/v1'.length).split('/');
      if (kind === 'pages' && pages.has(id)) return json(pages.get(id));
      if (kind === 'blocks' && action === 'children') {
        assert.ok(pages.has(id) || blocks.has(id));
        const siblings = children.get(id) ?? [];
        if (req.method === 'GET') return json(list(siblings));
        assert.equal(req.method, 'PATCH');
        const anchor = body.after ?? body.position?.after_block?.id;
        const pos = anchor
          ? siblings.findIndex((b) => b.id === anchor) + 1
          : body.position?.type === 'start'
            ? 0
            : siblings.length;
        if (anchor) assert.ok(pos > 0, 'unknown insertion anchor');
        change(id);
        return json(list(body.children.map((b, i) => add(id, b, pos + i))));
      }
      if (kind === 'blocks' && blocks.has(id)) {
        const b = blocks.get(id);
        if (req.method === 'PATCH' || req.method === 'DELETE') {
          change(id);
          if (req.method === 'DELETE' || body.in_trash || body.archived) {
            const siblings = children.get(b.parent[b.parent.type]);
            siblings.splice(siblings.indexOf(b), 1);
            b.in_trash = true;
          } else {
            Object.assign(b[b.type], body[b.type]);
          }
        }
        return json(b);
      }
      throw new Error('Unexpected fixture path ' + path);
    } catch (e) {
      errors.push(e);
      res.writeHead(400).end('Unexpected fixture request');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const cache = join(dir, 'kb.sqlite');
  const running = new Set();
  t.after(async () => {
    try {
      for (const stop of running) await stop();
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(errors, []);
  });
  function launch({ keys = true, writes = false, worker = false, auto = false } = {}) {
    const env = Object.fromEntries(
      Object.entries(fixtureEnv()).filter(([k]) => !/^(OPENAI_|PATH$)/i.test(k)),
    );
    Object.assign(env, {
      PATH: dir,
      NOTION_TOKEN: 'fixture-notion',
      NOTION_DATA_SOURCE_ID: source,
      KB_CACHE_PATH: cache,
      KB_ASSET_DIR: join(dir, 'vault'),
      KB_ENABLE_WRITES: String(writes),
      KB_BACKGROUND_SYNC_INTERVAL_SECONDS: worker ? '86400' : '0',
      KB_AUTO_ENRICH_NOTION: String(auto),
      PERCEPTION_TEST_ENDPOINT: endpoint,
    });
    if (keys)
      Object.assign(env, {
        KB_AI_BASE_URL: endpoint + '/v1',
        KB_AI_API_KEY: 'fixture-vlm',
        KB_VLM_MODEL: 'fixture-vision-model',
        KB_ASR_BASE_URL: endpoint + '/v1',
        KB_ASR_API_KEY: 'fixture-asr',
        KB_ASR_MODEL: 'fixture-asr-model',
      });
    const child = spawn(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--import',
        new URL('./perception-runtime-preload.mjs', import.meta.url).href,
        fileURLToPath(new URL('../dist/index.js', import.meta.url)),
        ...(worker ? ['--sync-worker'] : []),
      ],
      { env, windowsHide: true, stdio: [worker ? 'ignore' : 'pipe', 'pipe', 'pipe'] },
    );
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '',
      id = 0;
    child.stderr.on('data', (s) => {
      stderr = (stderr + s).slice(-3000);
    });
    async function stop() {
      if (!running.delete(stop)) return;
      if (worker) child.kill();
      else child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      try {
        const [code] = await closed;
        if (!worker) assert.equal(code, 0, stderr);
      } finally {
        clearTimeout(timer);
      }
    }
    running.add(stop);
    async function call(name, args = {}) {
      const n = ++id;
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: n,
          method: 'tools/call',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'perception-test', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
            name,
            arguments: args,
          },
        }) + '\n',
      );
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'MCP stopped: ' + stderr);
        const msg = JSON.parse(line.value);
        if (msg.id !== n) continue;
        if (msg.error || msg.result.isError)
          throw Error(msg.error?.message ?? msg.result.content[0].text);
        return JSON.parse(msg.result.content[0].text);
      }
    }
    return { call, stop };
  }
  function appendUserNote(parent, text) {
    change(parent);
    return add(
      parent,
      { type: 'paragraph', paragraph: { rich_text: rich(text) } },
      (children.get(parent) ?? []).length,
    );
  }
  return { cache, assets, calls, children, launch, appendUserNote };
}
