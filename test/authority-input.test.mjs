import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readBoundedJson } from '../dist/write/input.js';
import { parseEnvelope } from '../dist/write/protocol.js';
import { digest, inputSchema } from '../dist/domain/model.js';

const legacyLimit = 256 * 1024;
const defaultLimit = 512 * 1024;
const id = '11111111-1111-4111-8111-111111111111';
const invalidInput = { code: 'INVALID_INPUT' };
const read = (bytes, limit) => readBoundedJson(Readable.from([bytes]), limit);
const paddedObject = (size) => {
  const json = '{"ok":true}';
  return Buffer.from(json + ' '.repeat(size - Buffer.byteLength(json)));
};

test('default input bound accepts a schema-maximum control-character authority envelope intact', async () => {
  const control = '\u0001';
  const input = {
    title: control.repeat(200),
    kind: 'inference',
    scope: control.repeat(100),
    tags: Array.from({ length: 20 }, () => control.repeat(50)),
    source: control.repeat(1000),
    markdown: control.repeat(50000),
  };
  const envelope = {
    originId: 'a'.repeat(64),
    protocol: 1,
    nonce: id,
    rootId: id,
    dataSourceId: id,
    authorityId: 'a'.repeat(48),
    action: 'reconcile',
    expiresAt: 1790000000000,
    request: {
      kind: 'revise',
      operationId: id,
      id,
      expectedRevision: 'b'.repeat(64),
      input,
    },
    pendingRevision: 'c'.repeat(64),
  };
  assert.equal(inputSchema.safeParse(input).success, true);
  assert.deepEqual(parseEnvelope(envelope), envelope);
  const bytes = Buffer.from(JSON.stringify(envelope));
  assert.ok(bytes.byteLength > legacyLimit);
  assert.ok(bytes.byteLength < defaultLimit);
  const chunks = [];
  for (let at = 0; at < bytes.length; at += 4093) chunks.push(bytes.subarray(at, at + 4093));
  const actual = parseEnvelope(await readBoundedJson(Readable.from(chunks)));
  assert.deepEqual(actual, envelope);
  assert.equal(digest(actual.request), digest(envelope.request));
  assert.equal(actual.request.input.markdown.length, 50000);
  await assert.rejects(read(bytes, legacyLimit), invalidInput);
});

test('explicit legacy bound accepts exactly 256 KiB and rejects its next byte', async () => {
  assert.deepEqual(await read(paddedObject(legacyLimit), legacyLimit), { ok: true });
  await assert.rejects(read(paddedObject(legacyLimit + 1), legacyLimit), invalidInput);
  assert.deepEqual(await read(paddedObject(legacyLimit + 1)), { ok: true });
});

test('default bound accepts exactly 512 KiB and rejects over-bound input without truncation', async () => {
  assert.deepEqual(await read(paddedObject(defaultLimit)), { ok: true });
  await assert.rejects(read(paddedObject(defaultLimit + 1)), invalidInput);
  await assert.rejects(
    readBoundedJson(Readable.from([paddedObject(defaultLimit), Buffer.from(' ')])),
    invalidInput,
  );
});

test('caller-provided lower bound remains enforced', async () => {
  assert.deepEqual(await read(paddedObject(100), 100), { ok: true });
  await assert.rejects(read(paddedObject(101), 100), invalidInput);
});

test('strict UTF-8, byte streams and a single canonical envelope remain required', async () => {
  await assert.rejects(read(Buffer.from([0xff])), invalidInput);
  await assert.rejects(
    readBoundedJson(Readable.from([Buffer.from([0xe4]), Buffer.from([0xb8])])),
    invalidInput,
  );
  await assert.rejects(readBoundedJson(Readable.from(['{"ok":true}'])), invalidInput);
  await assert.rejects(read(Buffer.from('{"ok":true}{"ok":false}')), invalidInput);
  await assert.rejects(read(Buffer.from('{"ok":true} trailing')), invalidInput);
  assert.throws(() => parseEnvelope([]), invalidInput);
  assert.throws(() => parseEnvelope({}), invalidInput);
});
