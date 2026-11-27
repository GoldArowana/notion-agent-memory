import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  rawContainer,
  decodeRawContainer,
  rawContainerEncoding,
  rawHash,
} from '../dist/notion/raw-container.js';
import { digest } from '../dist/domain/model.js';
globalThis.fetch = async () => {
  throw Error('Offline codec test attempted a network call');
};
const make = (markdown) => ({
  kind: 'create',
  operationId: '55555555-5555-4555-8555-555555555555',
  input: {
    title: 'Offline',
    kind: 'fact',
    scope: 'offline',
    tags: [],
    source: 'synthetic offline fixture',
    markdown,
  },
});
const text = (content) => ({ type: 'text', text: { content } });
const legacy = (r) => ({
  object: 'block',
  type: 'code',
  code: {
    language: 'plain text',
    rich_text: [text(r.input.markdown)],
    caption: [
      text(
        `notion-memory:raw-markdown:v1;sha256=${rawHash(r.input.markdown)};operation=${r.operationId};request=${digest(r)}`,
      ),
    ],
  },
});

test('v2 preserves CRLF, standalone CR, blank lines, BOM, Unicode, paths and literal Markdown exactly', () => {
  const values = [
    '# H\r\n\r\nA\rB\n',
    '\ufeff# BOM\r\n',
    '中文😀𠀀 e\u0301 / é\n\n',
    String.raw`C:\Users\A B\AGENTS.md`,
    '    a\r\n\r\n    b\r\n\tlast\r',
    '````\n```\n\n````\n',
    '[x](https://example.invalid) <tag> *bold* \\_\r\n',
  ];
  for (const value of values) {
    const r = make(value),
      hash = digest(r),
      block = rawContainer(r);
    assert.equal(rawContainerEncoding([block]), 'raw-markdown-v2');
    for (const item of block.code.rich_text) {
      assert.match(item.text.content, /^[A-Za-z0-9+/=]+$/);
      item.text.content = item.text.content.replace(/\r\n/g, '\n');
    }
    assert.equal(decodeRawContainer([block], r.operationId, hash), value);
    assert.equal(digest(r), hash);
  }
});

test('50000 worst-case CJK characters use exactly 100 items without changing the input limit', () => {
  const r = make('汉'.repeat(50000)),
    block = rawContainer(r);
  assert.equal(Buffer.byteLength(r.input.markdown), 150000);
  assert.equal(block.code.rich_text.length, 100);
  assert.ok(block.code.rich_text.every((item) => item.text.content.length === 2000));
  assert.ok(Buffer.byteLength(JSON.stringify({ children: [block] })) < 500 * 1024);
  assert.equal(decodeRawContainer([block], r.operationId, digest(r)), r.input.markdown);
  assert.throws(() => rawContainer(make('汉'.repeat(50001))), { code: 'INVALID_INPUT' });
});

test('50000 UTF16-unit astral, combining, ASCII and newline boundaries remain exact', () => {
  for (const body of [
    '😀'.repeat(25000),
    'e\u0301'.repeat(25000),
    'a'.repeat(50000),
    '\n'.repeat(50000),
  ]) {
    const r = make(body),
      block = rawContainer(r);
    assert.equal(body.length, 50000);
    assert.ok(block.code.rich_text.length <= 100);
    assert.equal(decodeRawContainer([block], r.operationId, digest(r)), body);
  }
});

test('noncanonical base64, padding bits, whitespace and invalid UTF8 are refused', () => {
  const r = make('A');
  for (const encoded of [
    '',
    'QQ',
    'QQ===',
    'Q===',
    'QR==',
    'QQ==\n',
    ' QQ==',
    'QQ--',
    'QQ__',
    'éé==',
  ]) {
    const block = rawContainer(r);
    block.code.rich_text = [text(encoded)];
    assert.throws(() => decodeRawContainer([block], r.operationId, digest(r)), {
      code: 'INCOMPLETE',
    });
  }
  const bad = rawContainer(r);
  bad.code.rich_text = [text('/w==')];
  assert.throws(
    () => decodeRawContainer([bad], r.operationId, digest(r)),
    (error) => error.code === 'INCOMPLETE' && /UTF-8/.test(error.message),
  );
});

test('v2 marker/hash/operation binding and 100-item ceiling remain strict', () => {
  const r = make('# A\r\n'),
    block = rawContainer(r);
  assert.throws(
    () => decodeRawContainer([block], '66666666-6666-4666-8666-666666666666', digest(r)),
    { code: 'INCOMPLETE' },
  );
  assert.throws(() => decodeRawContainer([block], r.operationId, '0'.repeat(64)), {
    code: 'INCOMPLETE',
  });
  for (const mode of ['hash', 'encoding', 'items', 'annotation']) {
    const changed = structuredClone(block);
    if (mode === 'hash')
      changed.code.caption[0].text.content = changed.code.caption[0].text.content.replace(
        /sha256=[a-f0-9]{64}/,
        'sha256=' + '0'.repeat(64),
      );
    if (mode === 'encoding')
      changed.code.caption[0].text.content = changed.code.caption[0].text.content.replace(
        'encoding=base64',
        'encoding=base64url',
      );
    if (mode === 'items') changed.code.rich_text = Array.from({ length: 101 }, () => text('AAAA'));
    if (mode === 'annotation') changed.code.rich_text[0].annotations = { bold: true };
    assert.throws(() => decodeRawContainer([changed], r.operationId, digest(r)), {
      code: 'INCOMPLETE',
    });
  }
});

test('v1 remains read-only compatible without accepting its real CRLF normalization failure', () => {
  const r = make('# Existing v1\n\nbody\n'),
    block = legacy(r);
  assert.equal(rawContainerEncoding([block]), 'raw-markdown-v1');
  assert.equal(decodeRawContainer([block], r.operationId, digest(r)), r.input.markdown);
  const cr = make('# CRLF\r\n\r\nbody\r\n'),
    damaged = legacy(cr);
  damaged.code.rich_text[0].text.content = cr.input.markdown.replace(/\r\n/g, '\n');
  assert.throws(() => decodeRawContainer([damaged], cr.operationId, digest(cr)), {
    code: 'INCOMPLETE',
  });
});

test('synthetic CRLF-loss fixture is still rejected as v1 and preserved exactly by v2', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/synthetic-crlf-roundtrip.json', import.meta.url), 'utf8'),
  );
  const r = make(fixture.expectedMarkdown),
    old = legacy(r);
  old.code.rich_text = [text(fixture.actualMarkdown)];
  assert.equal(rawHash(r.input.markdown), fixture.expectedSha256);
  assert.equal(rawHash(fixture.actualMarkdown), fixture.actualSha256);
  assert.equal(r.input.markdown.replace(/\r\n/g, '\n'), fixture.actualMarkdown);
  assert.throws(() => decodeRawContainer([old], r.operationId, digest(r)), { code: 'INCOMPLETE' });
  const block = rawContainer(r);
  for (const item of block.code.rich_text)
    item.text.content = item.text.content.replace(/\r\n/g, '\n');
  assert.equal(decodeRawContainer([block], r.operationId, digest(r)), r.input.markdown);
});

test('synthetic 3912-character merged response retains exact original content', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/synthetic-merged-rich-text.json', import.meta.url), 'utf8'),
  );
  const r = fixture.request,
    block = rawContainer(r);
  assert.equal(digest(r), fixture.requestHash);
  assert.deepEqual(
    block.code.rich_text.map((item) => item.text.content.length),
    [2000, 1912],
  );
  const merged = block.code.rich_text.map((item) => item.text.content).join('');
  assert.equal(rawHash(merged), fixture.observedEncodedSha256);
  block.code.rich_text = [{ ...text(merged), plain_text: merged }];
  assert.equal(decodeRawContainer([block], r.operationId, digest(r)), r.input.markdown);
  assert.equal(rawHash(r.input.markdown), fixture.originalUtf8Sha256);
});

test('response may merge the maximum 200000 encoded characters while outbound remains 100 by 2000', () => {
  const r = make('汉'.repeat(50000)),
    block = rawContainer(r);
  assert.equal(block.code.rich_text.length, 100);
  assert.ok(block.code.rich_text.every((item) => item.text.content.length === 2000));
  const merged = block.code.rich_text.map((item) => item.text.content).join('');
  block.code.rich_text = [text(merged)];
  assert.equal(merged.length, 200000);
  assert.equal(decodeRawContainer([block], r.operationId, digest(r)), r.input.markdown);
});

test('aggregate overflow and oversized captions are rejected independently of merged item count', () => {
  const r = make('汉'.repeat(50000)),
    template = rawContainer(r);
  for (const items of [
    [text('A'.repeat(200001))],
    Array.from({ length: 100 }, () => text('A'.repeat(2001))),
  ]) {
    const block = structuredClone(template);
    block.code.rich_text = items;
    assert.throws(() => decodeRawContainer([block], r.operationId, digest(r)), {
      code: 'INCOMPLETE',
    });
  }
  for (const caption of [
    [text(template.code.caption[0].text.content + 'A'.repeat(2000))],
    [template.code.caption[0], text('A'.repeat(1800))],
  ]) {
    const block = structuredClone(template);
    block.code.caption = caption;
    assert.throws(() => decodeRawContainer([block], r.operationId, digest(r)), {
      code: 'INCOMPLETE',
    });
  }
  const old = legacy(make('a'.repeat(50000)));
  assert.equal(
    decodeRawContainer([old], make('a'.repeat(50000)).operationId, digest(make('a'.repeat(50000)))),
    'a'.repeat(50000),
  );
  old.code.rich_text.push(text('a'));
  assert.throws(() => decodeRawContainer([old], r.operationId, digest(r)), { code: 'INCOMPLETE' });
});
