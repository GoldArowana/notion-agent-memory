import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDownloader, DownloadHttpError } from '../dist/assets/safe-download.js';
import { stageLocal, stageRemote } from '../dist/assets/staging.js';
import { mediaFormat } from '../dist/assets/media-format.js';

const png = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);
const origin = 'https://media.example.org/cover.png?signature=fixture';
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

test('generic documents keep an inert storage MIME and ZIP-based Office attachments share a stable extension', () => {
  for (const type of ['application/json', 'text/csv', 'text/markdown']) {
    assert.deepEqual(mediaFormat(Buffer.from('document'), 'file', type), [
      'application/octet-stream',
      'bin',
    ]);
  }
  const ole = Buffer.from('d0cf11e0a1b11ae1', 'hex');
  assert.deepEqual(mediaFormat(ole, 'file', 'application/msword'), [
    'application/octet-stream',
    'bin',
  ]);
  assert.throws(
    () => mediaFormat(Buffer.from('document'), 'file', 'application/msword'),
    /signature/,
  );
  const zip = Buffer.from('504b0304', 'hex');
  assert.deepEqual(
    mediaFormat(zip, 'file', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    ['application/zip', 'zip'],
  );
  assert.throws(
    () => mediaFormat(Buffer.from('<html>test</html>'), 'file', 'text/html'),
    /signature/,
  );
  assert.throws(() => mediaFormat(Buffer.from('{}'), 'image', 'application/json'), /signature/);
});
const noWire = () => assert.fail('unexpected outbound connection');
const response = (status, headers, body = '') =>
  Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers });

test('the native HTTPS request uses the validated address set without a second DNS lookup', async (t) => {
  const answers = [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:4700:4700::1111', family: 6 },
  ];
  let resolutions = 0;
  const client = createDownloader(async () => {
    assert.equal(++resolutions, 1);
    return answers;
  });
  const get = t.mock.method(https, 'get', (url, options, connected) => {
    assert.equal(url.hostname, 'media.example.org');
    assert.equal(options.agent, false);
    options.lookup(url.hostname, { all: true }, (err, result) => {
      assert.equal(err, null);
      assert.deepEqual(result, answers);
    });
    options.lookup(url.hostname, { all: false }, (err, address, family) => {
      assert.equal(err, null);
      assert.deepEqual({ address, family }, answers[0]);
    });
    queueMicrotask(() => connected(response(200, {})));
    return Object.assign(new EventEmitter(), { setTimeout() {} });
  });
  syncBuiltinESMExports();
  t.after(() => {
    get.mock.restore();
    syncBuiltinESMExports();
  });
  (await client(origin)).body.destroy();
  assert.equal(get.mock.callCount(), 1);
});
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-stream-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function download(chunks, headers = {}) {
  return async () => ({ body: Readable.from(chunks), url: origin, ...headers });
}

test('media origin policy rejects local literals and mixed DNS responses before opening any socket', async () => {
  const blocked = createDownloader(noWire, noWire);
  for (const address of [
    '169.254.169.254',
    '127.0.0.1',
    '10.1.2.3',
    '100.100.100.200',
    '168.63.129.16',
    '[::1]',
    '[::ffff:127.0.0.1]',
    '[fd00::42]',
    '[2002:7f00:1::]',
    'localhost',
    'local.internal',
  ]) {
    await assert.rejects(blocked('https://' + address + '/asset'), /public address/);
  }
  await assert.rejects(blocked('http://media.example.org/'), /HTTPS/);
  await assert.rejects(blocked('https://user:pass@media.example.org/'), /credentials/);
  const mixed = createDownloader(
    async () => [...(await publicDns()), { address: '192.168.1.1', family: 4 }],
    noWire,
  );
  await assert.rejects(mixed(origin), /public address/);
});

test('every redirect pins its own verified addresses, preserves its TLS authority and closes rejected bodies', async () => {
  const names = [],
    authorities = [];
  const first = response(302, { location: 'https://cdn.example.org/final' });
  const second = response(200, { 'content-length': '3', 'content-type': 'image/png' }, 'abc');
  const client = createDownloader(
    async (host) => {
      names.push(host);
      return publicDns();
    },
    async (url, addresses) => {
      authorities.push(url.host);
      assert.deepEqual(addresses, await publicDns());
      return authorities.length === 1 ? first : second;
    },
  );
  const result = await client(origin);
  assert.deepEqual(names, ['media.example.org', 'cdn.example.org']);
  assert.deepEqual(authorities, names);
  assert.equal(result.contentLength, 3);
  assert.equal(result.url, 'https://cdn.example.org/final');
  assert.equal(first.destroyed, true);
  result.body.destroy();
  const toInternal = response(307, { location: 'https://127.0.0.1/redirected' });
  let calls = 0;
  await assert.rejects(
    createDownloader(publicDns, async () => {
      calls++;
      return toInternal;
    })(origin),
    /public address/,
  );
  assert.equal(calls, 1);
  assert.equal(toInternal.destroyed, true);
  const denied = response(403, {});
  await assert.rejects(
    createDownloader(publicDns, async () => denied)(origin),
    (e) => e instanceof DownloadHttpError && e.status === 403 && !e.message.includes('fixture'),
  );
  assert.equal(denied.destroyed, true);
});

test('streamed bytes get a content hash, verified MIME and private staged file with idempotent cleanup', async (t) => {
  const dir = await temp(t);
  const body = Buffer.concat([png, Buffer.alloc(96 * 1024, 0x55)]);
  let transferred = 0;
  const staged = await stageRemote(origin, 'image', {
    maxBytes: body.length,
    stagingDir: dir,
    onBytes: (n) => {
      transferred += n;
    },
    download: download([body.subarray(0, 3), body.subarray(3, 55), body.subarray(55)], {
      contentLength: body.length,
      contentType: 'application/octet-stream',
    }),
  });
  assert.equal(staged.sha256, createHash('sha256').update(body).digest('hex'));
  assert.equal(staged.byteSize, body.length);
  assert.equal(transferred, body.length);
  assert.equal(staged.mimeType, 'image/png');
  assert.equal(staged.extension, 'png');
  assert.equal(staged.filename, 'cover.png');
  assert.deepEqual(await readFile(staged.path), body);
  await staged.cleanup();
  await staged.cleanup();
  assert.deepEqual(await readdir(dir), []);
});

test('size, length, content signatures, stream failures and cancellation clean up staging', async (t) => {
  const dir = await temp(t);
  let consumed = 0,
    bytes = 0;
  async function* tooLarge() {
    for (let i = 0; i < 100; i++) {
      consumed++;
      yield Buffer.alloc(65536, i);
    }
  }
  await assert.rejects(
    stageRemote(origin, 'file', {
      maxBytes: 102400,
      stagingDir: dir,
      onBytes: (n) => {
        bytes += n;
      },
      download: download(tooLarge()),
    }),
    /size limit/,
  );
  assert.ok(consumed < 100);
  assert.ok(bytes > 102400);
  for (const [chunks, opts, pat] of [
    [[png], { contentLength: 99 }, /truncated/],
    [[png], { contentLength: 999999 }, /size limit/],
    [[png], { contentType: 'image/jpeg' }, /disagrees/],
    [[Buffer.from('<html>invalid</html>')], { contentType: 'image/png' }, /signature/],
    [[Buffer.from('%PDF-1.7')], {}, /modality/],
    [[], {}, /Empty/],
  ])
    await assert.rejects(
      stageRemote(origin, 'image', {
        maxBytes: 4096,
        stagingDir: dir,
        download: download(chunks, opts),
      }),
      pat,
    );
  async function* broken() {
    yield png;
    throw new Error('sensitive origin failure');
  }
  await assert.rejects(
    stageRemote(origin, 'image', { maxBytes: 4096, stagingDir: dir, download: download(broken()) }),
    (e) => !e.message.includes('sensitive') && /streaming/.test(e.message),
  );
  const abort = new AbortController();
  async function* stopped() {
    yield png;
    abort.abort();
    yield png;
  }
  await assert.rejects(
    stageRemote(origin, 'image', {
      maxBytes: 4096,
      stagingDir: dir,
      signal: abort.signal,
      download: download(stopped()),
    }),
    /cancelled/,
  );
  assert.deepEqual(await readdir(dir), []);
});

test('local ingest requires an allowlisted regular file and rejects directory junctions leading outside', async (t) => {
  const dir = await temp(t);
  const inside = join(dir, 'incoming'),
    outside = join(dir, 'other');
  await Promise.all([mkdir(inside), mkdir(outside)]);
  await writeFile(join(inside, 'cover.png'), png);
  await writeFile(join(outside, 'private.png'), png);
  await symlink(outside, join(inside, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const opts = { maxBytes: 1000, ingestRoots: [inside], stagingDir: join(dir, 'staging') };
  await assert.rejects(
    stageLocal(join(inside, 'cover.png'), 'image', { maxBytes: 1000 }),
    /allowed ingest roots/,
  );
  await assert.rejects(
    stageLocal(join(outside, 'private.png'), 'image', opts),
    /allowed ingest roots/,
  );
  await assert.rejects(
    stageLocal(join(inside, 'link', 'private.png'), 'image', opts),
    /allowed ingest roots/,
  );
  await mkdir(join(inside, 'directory'));
  await assert.rejects(stageLocal(join(inside, 'directory'), 'image', opts), /regular file/);
  const staged = await stageLocal(join(inside, 'cover.png'), 'image', opts);
  assert.equal(staged.filename, 'cover.png');
  assert.deepEqual(await readFile(staged.path), png);
  await staged.cleanup();
});

test('audio, video and PDF get MIME and extensions from magic bytes', async (t) => {
  const dir = await temp(t);
  for (const [modality, magic, mimeType, ext] of [
    ['audio', '524946460c00000057415645666d7420', 'audio/wav', 'wav'],
    ['video', '000000186674797069736f6d0000000069736f6d6d703432', 'video/mp4', 'mp4'],
    ['pdf', '255044462d312e37', 'application/pdf', 'pdf'],
    ['file', '010203', 'application/octet-stream', 'bin'],
  ]) {
    const staged = await stageRemote(origin, modality, {
      maxBytes: 1024,
      stagingDir: dir,
      download: download([Buffer.from(magic, 'hex')]),
    });
    assert.equal(staged.mimeType, mimeType);
    assert.equal(staged.extension, ext);
    await staged.cleanup();
  }
});
