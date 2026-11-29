import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, truncate } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenAICompatibleProvider, loadAiConfig } from '../dist/ai/provider.js';

async function fixture(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-ai-http-'));
  const path = join(dir, 'private-source');
  const bytes = Buffer.from('sample media bytes');
  await writeFile(path, bytes);
  const calls = [];
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const payload = Buffer.concat(chunks);
      const ct = req.headers['content-type'];
      const body = ct.startsWith('application/json')
        ? JSON.parse(payload.toString())
        : await new Response(payload, { headers: { 'content-type': ct } }).formData();
      calls.push({ body, url: req.url, auth: req.headers.authorization });
      const answer = await respond(calls.at(-1));
      if (answer.redirect) {
        res.writeHead(307, { location: answer.redirect }).end();
        return;
      }
      res
        .writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
        .end(JSON.stringify(answer.body ?? answer));
    } catch (e) {
      errors.push(e);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const config = {
    aiBaseUrl: base,
    aiApiKey: 'fixture-vision',
    vlmModel: 'test-vlm',
    asrApiKey: 'fixture-asr',
    asrModel: 'test-asr',
  };
  const absent = async () => {
    throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
  };
  return {
    base,
    path,
    bytes,
    calls,
    config,
    provider: new OpenAICompatibleProvider(config, { run: absent }),
  };
}
const assistant = (json, finish_reason = 'stop') => ({
  choices: [{ finish_reason, message: { role: 'assistant', content: JSON.stringify(json) } }],
});
const picture = {
  ocr_text: '  code(12)\n   next  ',
  description: 'cache feeds an index',
  summary: 'Data graph',
  tags: ['index', 'index', 'diagram'],
};

test('vision uses native Chat Completions with a bounded data URL and preserves verbatim OCR', async (t) => {
  const f = await fixture(t, () => assistant(picture));
  const out = await f.provider.analyzeVisualOrPdf({
    path: f.path,
    mimeType: 'image/png',
    modality: 'image',
  });
  assert.equal(f.calls.length, 1);
  const { body, auth, url } = f.calls[0];
  assert.equal(url, '/v1/chat/completions');
  assert.equal(auth, 'Bearer fixture-vision');
  assert.equal(body.model, 'test-vlm');
  assert.equal(
    body.messages[1].content[1].image_url.url,
    'data:image/png;base64,' + f.bytes.toString('base64'),
  );
  assert.equal(out.full_text, picture.ocr_text);
  assert.match(out.summary, /cache feeds an index/);
  assert.deepEqual(out.extracted_tags, ['index', 'diagram']);
  await truncate(f.path, 16 * 1024 * 1024 + 1);
  await assert.rejects(
    () => f.provider.analyzeVisualOrPdf({ path: f.path, mimeType: 'image/png', modality: 'image' }),
    /16 MiB/,
  );
  assert.equal(f.calls.length, 1);
});

test('ASR uploads a file-backed multipart body and preserves seconds, speaker and video fallback', async (t) => {
  const f = await fixture(t, () => ({
    text: 'speech',
    segments: [{ start: 1.501, end: 3.257, text: 'speech', speaker: 'A' }],
  }));
  for (const [modality, mimeType, filename] of [
    ['audio', 'audio/wav', 'recording.wav'],
    ['video', 'video/mp4', 'recording.mp4'],
  ]) {
    const out = await f.provider.analyzeAudioOrVideo({ path: f.path, mimeType, modality });
    const { url, body, auth } = f.calls.at(-1);
    assert.equal(url, '/v1/audio/transcriptions');
    assert.equal(auth, 'Bearer fixture-asr');
    assert.equal(body.get('model'), 'test-asr');
    assert.equal(body.get('response_format'), 'verbose_json');
    assert.equal(body.get('timestamp_granularities[]'), 'segment');
    const file = body.get('file');
    assert.equal(file.name, filename);
    assert.equal(file.type, mimeType);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), f.bytes);
    assert.deepEqual(out.structured_segments, [
      { start_ms: 1501, end_ms: 3257, text: 'speech', speaker: 'A' },
    ]);
  }
});

test('PDF fallback uses native file input, validates physical page numbers and preserves blank pages', async (t) => {
  let invalid = false;
  const f = await fixture(t, () =>
    assistant({
      summary: 'Paper',
      tags: ['paper'],
      pages: [
        { page_number: 1, text: '' },
        { page_number: invalid ? 3 : 2, text: 'result', visual_note: 'diagram' },
      ],
    }),
  );
  const params = { modality: 'pdf', mimeType: 'application/pdf', path: f.path };
  const out = await f.provider.analyzeVisualOrPdf(params);
  const file = f.calls[0].body.messages[1].content[1].file;
  assert.equal(file.filename, 'document.pdf');
  assert.match(file.file_data, /^data:application\/pdf;base64,/);
  assert.deepEqual(out.structured_segments, [
    { page_number: 1, text: '' },
    { page_number: 2, text: 'result', visual_note: 'diagram' },
  ]);
  invalid = true;
  await assert.rejects(() => f.provider.analyzeVisualOrPdf(params), /page number/);
  invalid = false;
  const known = new OpenAICompatibleProvider(f.config, {
    run: async (tool) => {
      if (tool === 'pdfinfo') return { stdout: 'Pages: 3', stderr: '' };
      throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
    },
  });
  await assert.rejects(() => known.analyzeVisualOrPdf(params), /cover every source page/);
});

test('embedded PDF text stays exact, with scanned OCR and a separately bounded semantic digest', async (t) => {
  const f = await fixture(t, ({ body }) => {
    if (body.messages[1].content[1].type === 'image_url') {
      assert.match(body.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);
      return assistant(picture);
    }
    assert.equal(body.messages[1].content[1].type, 'text');
    assert.ok(body.messages[1].content[1].text.length < 17000);
    return assistant({ summary: 'document synthesis', tags: ['index', 'paper'] });
  });
  const long = 'embedded '.repeat(3000);
  const p = new OpenAICompatibleProvider(f.config, {
    run: async (tool, args) => {
      if (tool === 'pdftotext') return { stdout: long + '\f\f', stderr: '' };
      assert.equal(tool, 'pdftoppm');
      await writeFile(args.at(-1) + '.jpg', f.bytes);
      return { stdout: '', stderr: '' };
    },
  });
  const out = await p.analyzeVisualOrPdf({
    modality: 'pdf',
    mimeType: 'application/pdf',
    path: f.path,
  });
  assert.equal(out.structured_segments[0].text, long);
  assert.equal(out.structured_segments[1].text, picture.ocr_text);
  assert.match(out.structured_segments[1].visual_note, /cache feeds/);
  assert.equal(out.summary, 'document synthesis');
  assert.deepEqual(out.extracted_tags, ['index', 'diagram', 'paper']);
});

test('missing credentials disable inference, distinct ASR endpoints never inherit vision credentials', async (t) => {
  const p = new OpenAICompatibleProvider(loadAiConfig({}));
  assert.deepEqual(p.capabilities, { vision: false, asr: false });
  await assert.rejects(
    () => p.analyzeVisualOrPdf({ modality: 'image', mimeType: 'image/png', path: 'missing' }),
    /unconfigured/,
  );
  const f = await fixture(t, () => ({}));
  const isolated = new OpenAICompatibleProvider(
    loadAiConfig({
      KB_AI_API_KEY: 'original-private-key',
      KB_AI_BASE_URL: f.base + '/v1',
      KB_ASR_BASE_URL: f.base + '/other',
    }),
  );
  assert.deepEqual(isolated.capabilities, { vision: true, asr: false });
  await assert.rejects(
    () => isolated.analyzeAudioOrVideo({ modality: 'audio', mimeType: 'audio/wav', path: f.path }),
    /unconfigured/,
  );
  assert.equal(f.calls.length, 0);
  assert.throws(
    () => new OpenAICompatibleProvider({ aiBaseUrl: 'https://private-token@example.org/a' }),
    (e) => !e.message.includes('private-token'),
  );
});

test('provider failures omit origin secrets, reject redirects, incomplete model output and untimed transcript', async (t) => {
  const f = await fixture(t, () => answer);
  const image = { modality: 'image', mimeType: 'image/png', path: f.path };
  let answer = { status: 403, body: { error: 'sensitive-origin-message' } };
  await assert.rejects(
    () => f.provider.analyzeVisualOrPdf(image),
    (e) => /403/.test(e.message) && !e.message.includes('sensitive'),
  );
  answer = { redirect: f.base + '/sensitive-redirect' };
  await assert.rejects(() => f.provider.analyzeVisualOrPdf(image), /connection failed/);
  answer = assistant(picture, 'length');
  await assert.rejects(() => f.provider.analyzeVisualOrPdf(image), /complete perception/);
  answer = { text: 'transcript without times' };
  await assert.rejects(
    () =>
      f.provider.analyzeAudioOrVideo({ modality: 'audio', mimeType: 'audio/wav', path: f.path }),
    /timestamped segments/,
  );
  answer = { text: 'speech', segments: [{ start: 4, end: 2, text: 'speech' }] };
  await assert.rejects(
    () =>
      f.provider.analyzeAudioOrVideo({ modality: 'audio', mimeType: 'audio/wav', path: f.path }),
    /time range/,
  );
  assert.equal(f.calls.length, 5);
});

test('preflight failures do not mark paid requests and a cancelled lease prevents outbound inference', async (t) => {
  const f = await fixture(t, () => assistant(picture));
  const input = { path: f.path, mimeType: 'image/png', modality: 'image' };
  let marks = 0;
  const beforeRequest = () => {
    marks++;
  };
  await f.provider.analyzeVisualOrPdf({ ...input, beforeRequest });
  await assert.rejects(
    () =>
      f.provider.analyzeVisualOrPdf({
        ...input,
        beforeRequest() {
          throw new Error('Source was archived');
        },
      }),
    /archived/,
  );
  await truncate(f.path, 16 * 1024 * 1024 + 1);
  await assert.rejects(() => f.provider.analyzeVisualOrPdf({ ...input, beforeRequest }), /16 MiB/);
  assert.equal(marks, 1);
  assert.equal(f.calls.length, 1);
});

test('large audio posts bounded pieces with the real encoder offset; video fuses OCR with speech and silent frames', async (t) => {
  const f = await fixture(t, ({ body }) =>
    body instanceof FormData
      ? { text: 'line', segments: [{ start: 0.125, end: 3.25, text: 'line', speaker: 'host' }] }
      : assistant(picture),
  );
  await truncate(f.path, 25 * 1024 * 1024 + 8);
  const run = async (tool, args, dir) => {
    const reply = { stdout: '', stderr: '' };
    if (tool === 'ffprobe')
      return {
        ...reply,
        stdout: JSON.stringify({
          streams: [{ codec_type: 'audio' }, { codec_type: 'video' }],
          format: { duration: '3700' },
        }),
      };
    assert.equal(tool, 'ffmpeg');
    if (args.includes('-version')) return reply;
    if (args.includes('segment')) {
      await Promise.all(['part-000.mp3', 'part-001.mp3'].map((n) => writeFile(join(dir, n), n)));
      return {
        ...reply,
        stdout: 'part-000.mp3,0.000000,1200.024000\npart-001.mp3,1200.024000,1800.000000\n',
      };
    }
    if (args.includes('-vn')) {
      await writeFile(args.at(-1), 'mono track');
      return reply;
    }
    assert.ok(args.includes('-vf'));
    await Promise.all(['frame-001.jpg', 'frame-002.jpg'].map((n) => writeFile(join(dir, n), n)));
    return {
      ...reply,
      stderr:
        '[Parsed_showinfo_0 @ fixture] n: 0 pts: 10 pts_time: 1\n[Parsed_showinfo_0 @ fixture] n: 1 pts: 100 pts_time: 30',
    };
  };
  const provider = new OpenAICompatibleProvider(f.config, { run });
  let marks = 0;
  const result = await provider.analyzeAudioOrVideo({
    path: f.path,
    mimeType: 'audio/wav',
    modality: 'audio',
    beforeRequest: () => {
      marks++;
    },
  });
  assert.equal(marks, 2);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(
    result.structured_segments.map((s) => [s.start_ms, s.end_ms, s.speaker]),
    [
      [125, 3250, 'host'],
      [1200149, 1203274, 'host'],
    ],
  );
  assert.equal(result.full_text, 'line\nline');
  for (const call of f.calls) {
    assert.equal(call.body.get('file').type, 'audio/mpeg');
    assert.ok(call.body.get('file').size < 100);
  }
  const video = await provider.analyzeAudioOrVideo({
    path: f.path,
    mimeType: 'video/mp4',
    modality: 'video',
  });
  assert.equal(video.provider_model, 'test-asr + test-vlm');
  assert.match(
    video.structured_segments.find((s) => s.start_ms === 125).visual_note,
    /cache feeds an index/,
  );
  const silent = video.structured_segments.find((s) => s.start_ms === 30000);
  assert.equal(silent.text, '');
  assert.match(silent.visual_note, /code\(12\)/);
  assert.deepEqual(video.extracted_tags, ['index', 'diagram']);
});
