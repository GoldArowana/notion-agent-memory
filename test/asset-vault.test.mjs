import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, writeFile, rm, readdir, readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { LocalFsVault, S3CompatibleVault } from '../dist/assets/vault.js';
import { signS3Request, presignS3Get } from '../dist/assets/s3-sigv4.js';

const credentials = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/' + 'bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
};
const date = new Date('2013-05-24T00:00:00Z');
const sample = new URL('https://examplebucket.s3.amazonaws.com/test.txt');

// Published S3 examples: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
test('SigV4 matches AWS S3 authorization vectors for GET Range and encoded PUT path', () => {
  const get = signS3Request(credentials, 'GET', sample, { Range: 'bytes=0-9' }, undefined, date);
  assert.equal(get.get('x-amz-date'), '20130524T000000Z');
  assert.equal(
    get.get('authorization'),
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
  const put = signS3Request(
    credentials,
    'PUT',
    new URL('/test$file.text', sample),
    {
      date: date.toUTCString(),
      'x-amz-storage-class': 'REDUCED_REDUNDANCY',
    },
    createHash('sha256').update('Welcome to Amazon S3.').digest('hex'),
    date,
  );
  assert.match(
    put.get('authorization'),
    /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/,
  );
});

// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html
test('S3 presigning matches the AWS example and uses RFC3986 query ordering and escaping', () => {
  const presigned = new URL(presignS3Get(credentials, sample, 86400, date));
  assert.equal(
    presigned.searchParams.get('X-Amz-Signature'),
    'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
  );
  assert.equal(presigned.searchParams.get('X-Amz-Expires'), '86400');
  const withReserved = new URL('/space%20and%20%E7%8C%AB?foo=two%20words&a2=1&a=+&a=%21', sample);
  const encoded = presignS3Get(credentials, withReserved, 1, date);
  assert.ok(encoded.includes('&a=%21&a=%2B&a2=1&foo=two%20words&'));
  for (const ttl of [0, 604801, 2.5])
    assert.throws(() => presignS3Get(credentials, sample, ttl, date), /lifetime/);
});

async function stage(t, content = Buffer.from('PCM payload fixture')) {
  const directory = await mkdtemp(join(tmpdir(), 'notion-vault-unit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sha256 = createHash('sha256').update(content).digest('hex');
  const path = join(directory, 'private-stage');
  await writeFile(path, content, { mode: 0o600 });
  return {
    directory,
    content,
    input: { path, sha256, byteSize: content.length, mimeType: 'audio/wav', extension: 'wav' },
  };
}

test('local CAS publishes complete files once, isolates staging and supports inclusive stream ranges', async (t) => {
  const { input, directory, content } = await stage(t);
  const root = join(directory, 'vault');
  const vault = new LocalFsVault(root);
  const other = new LocalFsVault(root);
  const both = await Promise.all([vault.publish(input), other.publish(input)]);
  assert.deepEqual(both.map((r) => r.created).sort(), [false, true]);
  const { storageKey: key, persistentUri } = both[0];
  const hash = input.sha256;
  assert.equal(key, 'cas/' + hash.slice(0, 2) + '/' + hash.slice(2, 4) + '/' + hash + '.wav');
  assert.equal(await vault.has(key), true);
  assert.deepEqual(await readdir(join(root, 'cas', hash.slice(0, 2), hash.slice(2, 4))), [
    hash + '.wav',
  ]);
  assert.deepEqual(await readFile(new URL(persistentUri)), content);
  assert.deepEqual(
    await buffer(await vault.createReadStream(key, { start: 1, end: 3 })),
    content.subarray(1, 4),
  );
  await writeFile(input.path, 'mutated');
  assert.deepEqual(await buffer(await vault.createReadStream(key)), content);
  assert.equal((await vault.publish(input)).created, false);
  assert.throws(() => vault.accessUrl('../secret'), /Invalid CAS/);
  await assert.rejects(vault.createReadStream(key, { start: 3, end: 2 }), /byte range/);
  assert.equal(vault.identity, other.identity);
  assert.notEqual(vault.identity, new LocalFsVault(directory).identity);
});

async function mockS3(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.destroy();
      t.diagnostic(err.stack);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return 'http://127.0.0.1:' + server.address().port + '/s3/';
}

test('signed S3 streams use HEAD for dedup and conditional PUT, return ranged bytes, CDN and signed URLs', async (t) => {
  const { input, content } = await stage(t);
  const calls = [],
    objects = new Map();
  const endpoint = await mockS3(t, async (req, res) => {
    calls.push(req.method);
    assert.match(req.url, /^\/s3\/media-bucket\/cas\//);
    const payload = req.headers['x-amz-content-sha256'];
    const auth = req.headers.authorization;
    const names = /SignedHeaders=([^,]+)/.exec(auth)[1].split(';');
    const signed = Object.fromEntries(names.map((n) => [n, req.headers[n]]));
    assert.equal(
      signS3Request(credentials, req.method, new URL(req.url, endpoint), signed, payload, date).get(
        'authorization',
      ),
      auth,
    );
    const key = req.url;
    if (req.method === 'HEAD') {
      if (!objects.has(key)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-length': objects.get(key).length }).end();
    } else if (req.method === 'PUT') {
      assert.equal(req.headers['if-none-match'], '*');
      assert.equal(req.headers['content-type'], 'audio/wav');
      assert.equal(req.headers['content-length'], String(content.length));
      const bytes = await buffer(req);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), payload);
      assert.deepEqual(bytes, content);
      objects.set(key, bytes);
      res.writeHead(200).end();
    } else if (req.method === 'GET') {
      const bytes = objects.get(key);
      if (req.headers.range) {
        assert.equal(req.headers.range, 'bytes=2-6');
        res
          .writeHead(206, { 'content-range': 'bytes 2-6/' + bytes.length })
          .end(bytes.subarray(2, 7));
      } else res.writeHead(200).end(bytes);
    }
  });
  const config = {
    ...credentials,
    endpoint,
    bucket: 'media-bucket',
    publicBaseUrl: 'https://cdn.example.org/kb',
    now: () => date,
  };
  const vault = new S3CompatibleVault(config);
  const [first, second] = await Promise.all([vault.publish(input), vault.publish(input)]);
  const key = first.storageKey;
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.publicUrl, 'https://cdn.example.org/kb/' + key);
  assert.equal(first.persistentUri, 's3://media-bucket/' + key);
  assert.equal((await vault.publish(input)).created, false);
  assert.equal(await vault.has(key), true);
  assert.equal(new URL(vault.accessUrl(key, 70)).searchParams.get('X-Amz-Expires'), '70');
  assert.deepEqual(await buffer(await vault.createReadStream(key)), content);
  assert.deepEqual(
    await buffer(await vault.createReadStream(key, { start: 2, end: 6 })),
    content.subarray(2, 7),
  );
  assert.deepEqual(calls, ['HEAD', 'PUT', 'HEAD', 'HEAD', 'GET', 'GET']);
  assert.equal(objects.size, 1);
  assert.equal(
    vault.identity,
    new S3CompatibleVault({
      ...config,
      publicBaseUrl: 'https://changed.example.org',
      secretAccessKey: 'rotated',
    }).identity,
  );
  assert.notEqual(
    vault.identity,
    new S3CompatibleVault({ ...config, bucket: 'other-bucket' }).identity,
  );
});

test('concurrent conditional conflict rechecks the object; unexpected redirects and range responses fail', async (t) => {
  const { input, content } = await stage(t);
  let requests = 0,
    mode = 'race';
  const endpoint = await mockS3(t, async (req, res) => {
    requests++;
    if (mode === 'redirect') return res.writeHead(307, { location: '/elsewhere' }).end();
    if (mode === 'range') return res.writeHead(200).end('ignored range');
    if (req.method === 'PUT') {
      assert.deepEqual(await buffer(req), content);
      return res.writeHead(412).end();
    }
    if (requests === 1) return res.writeHead(404).end();
    res.writeHead(200, { 'content-length': input.byteSize }).end();
  });
  const vault = new S3CompatibleVault({ ...credentials, endpoint, bucket: 'test-bucket' });
  const { path: _path, ...metadata } = input;
  const published = await vault.publish({ ...metadata, blob: new Blob([content]) });
  assert.equal(published.created, false);
  assert.equal(published.publicUrl, null);
  assert.equal(requests, 3);
  mode = 'redirect';
  await assert.rejects(vault.has(published.storageKey), /HTTP 307/);
  assert.equal(requests, 4);
  mode = 'range';
  await assert.rejects(
    vault.createReadStream(published.storageKey, { start: 0, end: 3 }),
    /HTTP 200/,
  );
  assert.throws(
    () =>
      new S3CompatibleVault({
        ...credentials,
        endpoint: 'http://example.com',
        bucket: 'test-bucket',
      }),
    /Invalid vault endpoint/,
  );
});
