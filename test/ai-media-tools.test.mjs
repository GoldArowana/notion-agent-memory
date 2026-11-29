import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPreparedAudio, withPreparedPdf, withPreparedVideo } from '../dist/ai/media-tools.js';

const ok = (stdout = '', stderr = '') => ({ stdout, stderr });
function missing() {
  throw Object.assign(new Error('optional tool unavailable'), { code: 'ENOENT' });
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-media-tools-test-'));
  const path = join(dir, 'input with spaces');
  await writeFile(path, 'fixture');
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { dir, path };
}
async function clean(dir) {
  assert.deepEqual(await readdir(dir), ['input with spaces']);
}

test('PDF extraction keeps page numbers and code indentation, renders only scanned pages, and releases borrowed files', async (t) => {
  const { dir, path } = await fixture(t);
  const calls = [];
  const run = async (tool, args) => {
    calls.push(tool);
    if (tool === 'pdftotext') return ok('  embedded = 2\n\f\fchart 9.4\n\f');
    assert.equal(tool, 'pdftoppm');
    assert.equal(args[args.indexOf('-f') + 1], '2');
    assert.equal(args[args.indexOf('-l') + 1], '2');
    await writeFile(args.at(-1) + '.jpg', 'thumbnail');
    return ok();
  };
  await withPreparedPdf(
    path,
    async (pages) => {
      assert.deepEqual(
        pages.map((p) => [p.page_number, p.text]),
        [
          [1, '  embedded = 2'],
          [2, ''],
          [3, 'chart 9.4'],
        ],
      );
      assert.equal(await readFile(pages[1].imagePath, 'utf8'), 'thumbnail');
      assert.ok(!pages[0].imagePath && !pages[2].imagePath);
    },
    { tempDir: dir, run },
  );
  assert.deepEqual(calls, ['pdftotext', 'pdftoppm']);
  await clean(dir);
});

test('PDF tools can render by page count or return the whole-file fallback when page rendering is unavailable', async (t) => {
  const { dir, path } = await fixture(t);
  const render = async (tool, args) => {
    if (tool === 'pdftotext') missing();
    if (tool === 'pdfinfo') return ok('Title: Example\nPages:  2\n');
    await writeFile(args.at(-1) + '.jpg', 'image');
    return ok();
  };
  await withPreparedPdf(
    path,
    async (pages) => {
      assert.deepEqual(
        pages.map((p) => p.page_number),
        [1, 2],
      );
      assert.ok(pages.every((p) => p.imagePath && p.text === ''));
    },
    { tempDir: dir, run: render },
  );
  await withPreparedPdf(path, async (pages) => assert.equal(pages, null), {
    tempDir: dir,
    run: missing,
  });
  await withPreparedPdf(path, async (pages) => assert.equal(pages, null), {
    tempDir: dir,
    run: async (tool) => {
      if (tool === 'pdftotext') return ok('kept until fallback\f\f');
      missing();
    },
  });
  await clean(dir);
});

test('PDF resource or provider failures clean the scratch directory and hide native diagnostics', async (t) => {
  const { dir, path } = await fixture(t);
  await assert.rejects(
    withPreparedPdf(path, async () => assert.fail(), {
      tempDir: dir,
      run: async () => ok('x\f'.repeat(513)),
    }),
    /page limit/,
  );
  await assert.rejects(
    withPreparedPdf(path, async () => assert.fail(), {
      tempDir: dir,
      run: async () => {
        throw new Error('private content from stderr');
      },
    }),
    (e) => e.message.includes('pdftotext') && !e.message.includes('private content'),
  );
  await assert.rejects(
    withPreparedPdf(
      path,
      async () => {
        throw new Error('provider refused');
      },
      { tempDir: dir, run: async () => ok('text') },
    ),
    /provider refused/,
  );
  await clean(dir);
});

test('video preprocessing returns mono 16 kHz and filtered presentation timestamps, restricts input protocols, and bounds thumbnails', async (t) => {
  const { dir, path } = await fixture(t);
  const run = async (tool, args, cwd) => {
    if (args[0] === '-version') return ok('ffmpeg');
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file');
    const allowed = args[args.indexOf('-format_whitelist') + 1].split(',');
    assert.ok(allowed.includes('mov') && !allowed.includes('hls') && !allowed.includes('concat'));
    if (tool === 'ffprobe')
      return ok(
        JSON.stringify({
          format: { duration: '2400' },
          streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
        }),
      );
    if (args.at(-1).endsWith('.mp3')) {
      assert.equal(args[args.indexOf('-ar') + 1], '16000');
      assert.equal(args[args.indexOf('-ac') + 1], '1');
      assert.ok(args.includes('aresample=16000:async=1:first_pts=0'));
      await writeFile(args.at(-1), 'audio');
      return ok();
    }
    assert.ok(args.includes('24'));
    assert.match(args[args.indexOf('-vf') + 1], /prev_selected_t,100/);
    await writeFile(join(cwd, 'frame-001.jpg'), 'image1');
    await writeFile(join(cwd, 'frame-002.jpg'), 'image2');
    return ok(
      '',
      '[Parsed_showinfo_2 @ 0001] n:   0 pts:   190 pts_time:0.38 x\n[Parsed_showinfo_2 @ 0001] n:   1 pts:   50445 pts_time:100.89 x',
    );
  };
  await withPreparedVideo(
    path,
    async (media) => {
      assert.equal(media.usedFfmpeg, true);
      assert.equal(await readFile(media.audioPath, 'utf8'), 'audio');
      assert.deepEqual(
        media.frames.map((f) => f.start_ms),
        [380, 100890],
      );
      assert.equal(await readFile(media.frames[1].path, 'utf8'), 'image2');
    },
    { tempDir: dir, run },
  );
  await clean(dir);
});

test('video preparation falls back to the original container without ffmpeg and supports silent video without ffprobe', async (t) => {
  const { dir, path } = await fixture(t);
  await withPreparedVideo(
    path,
    async (result) => assert.deepEqual(result, { audioPath: path, frames: [], usedFfmpeg: false }),
    { tempDir: dir, run: missing },
  );
  const run = async (tool, args, cwd) => {
    if (tool === 'ffprobe') missing();
    if (args[0] === '-version') return ok();
    if (args.at(-1) === '-')
      return ok(
        '',
        'Input #0, matroska\n  Duration: 00:00:55.00\n  Stream #0:0: Video: hevc\nStream mapping:\n',
      );
    assert.ok(!args.includes('0:a:0'));
    await writeFile(join(cwd, 'frame-001.jpg'), 'frame');
    return ok('', '[Parsed_showinfo_2 @ 11] n: 0 pts: 0 pts_time:0 color_range:tv');
  };
  await withPreparedVideo(
    path,
    async (result) => {
      assert.equal(result.audioPath, null);
      assert.deepEqual(
        result.frames.map((f) => f.start_ms),
        [0],
      );
    },
    { tempDir: dir, run },
  );
  await clean(dir);
});

test('video tools honor ASR-only selection, reject missing timestamp evidence, and cancel before executing commands', async (t) => {
  const { dir, path } = await fixture(t);
  const probe = JSON.stringify({
    format: { duration: '90' },
    streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
  });
  const run = async (_, args, cwd) => {
    if (args[0] === '-version') return ok();
    if (args.includes('-show_entries')) return ok(probe);
    if (args.includes('0:a:0')) await writeFile(args.at(-1), 'audio');
    else await writeFile(join(cwd, 'frame-001.jpg'), 'frame');
    return ok();
  };
  await withPreparedVideo(
    path,
    async (media) => {
      assert.equal(media.frames.length, 0);
      assert.ok(media.audioPath.endsWith('.mp3'));
    },
    { tempDir: dir, includeFrames: false, run },
  );
  await assert.rejects(
    withPreparedVideo(path, async () => assert.fail(), { tempDir: dir, includeAudio: false, run }),
    /aligned/,
  );
  await assert.rejects(
    withPreparedVideo(path, async () => assert.fail(), {
      tempDir: dir,
      signal: AbortSignal.abort(),
      run: async () => assert.fail(),
    }),
    /cancelled/,
  );
  await clean(dir);
});

test('large audio decodes once into bounded parts with muxer clock offsets and small or ffmpeg-less inputs pass directly', async (t) => {
  const { dir, path } = await fixture(t);
  await withPreparedAudio(path, async (parts) => assert.deepEqual(parts, [{ path, start_ms: 0 }]), {
    tempDir: dir,
    run: async () => assert.fail(),
  });
  await truncate(path, 24 * 1024 * 1024 + 1);
  let encodes = 0;
  const run = async (tool, args, cwd) => {
    assert.equal(tool, 'ffmpeg');
    assert.equal(args[args.indexOf('-segment_time') + 1], '1200');
    assert.equal(args[args.indexOf('-segment_list') + 1], 'pipe:1');
    assert.ok(args.includes('16' + '000'));
    encodes++;
    await Promise.all([
      writeFile(join(cwd, 'part-000.mp3'), 'part A'),
      writeFile(join(cwd, 'part-001.mp3'), 'part B'),
    ]);
    return ok('part-000.mp3,0.000000,1200.024000\npart-001.mp3,1200.024000,1800.000000\n');
  };
  await withPreparedAudio(
    path,
    async (parts) => {
      assert.deepEqual(
        parts.map((p) => p.start_ms),
        [0, 1200024],
      );
      assert.equal(await readFile(parts[1].path, 'utf8'), 'part B');
    },
    { tempDir: dir, run },
  );
  assert.equal(encodes, 1);
  await withPreparedAudio(path, async (parts) => assert.deepEqual(parts, [{ path, start_ms: 0 }]), {
    tempDir: dir,
    run: missing,
  });
  await clean(dir);
});

test('audio rejects an overlong or incomplete manifest, and long videos share the same one-pass segmentation', async (t) => {
  const { dir, path } = await fixture(t);
  await truncate(path, 24 * 1024 * 1024 + 1);
  for (const row of ['part-000.mp3,0,43201.2', 'part-003.mp3,0,500']) {
    await assert.rejects(
      withPreparedAudio(path, async () => assert.fail(), {
        tempDir: dir,
        run: async () => ok(row),
      }),
      /limit|manifest/,
    );
  }
  let encodes = 0;
  await withPreparedVideo(
    path,
    async (video) => {
      assert.equal(video.audioPath, null);
      assert.equal(video.audioParts[0].start_ms, 0);
      assert.equal(await readFile(video.audioParts[0].path, 'utf8'), 'recording');
    },
    {
      includeFrames: false,
      tempDir: dir,
      run: async (tool, args, cwd) => {
        if (args[0] === '-version') return ok();
        if (tool === 'ffprobe')
          return ok(
            JSON.stringify({
              format: { duration: '7200' },
              streams: [{ codec_type: 'audio' }, { codec_type: 'video' }],
            }),
          );
        assert.ok(args.at(-1).endsWith('part-%03d.mp3'));
        encodes++;
        await writeFile(join(cwd, 'part-000.mp3'), 'recording');
        return ok('part-000.mp3,0.000000,1200.024000\n');
      },
    },
  );
  assert.equal(encodes, 1);
  await clean(dir);
});
