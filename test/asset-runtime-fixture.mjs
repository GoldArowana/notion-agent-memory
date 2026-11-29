// Loaded only into an isolated test child. The MCP server, worker, vault, staging and SQLite are real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import './mcp-notion.mjs';

const notion = globalThis.fetch;
const { caseName, dir, sourceId, pages } = JSON.parse(process.env.ASSET_TEST_FIXTURE);
const log = (record) => appendFileSync(dir + '/events.jsonl', JSON.stringify(record) + '\n');
const objects = new Map();
const png = readFileSync(dir + '/input/image.png');
const sha = createHash('sha256').update(png).digest('hex');
const expiry = (offset) => new Date(Date.now() + offset).toISOString();

if (caseName === 'worker') {
  // Only the media-origin transport is synthetic. Split every image across chunks so
  // the same bytes reach the actual streaming inspector, hash, disk stage and vault.
  const originModule = new URL('../dist/assets/safe-download.js', import.meta.url);
  const origin = await import(originModule);
  mock.module(originModule, {
    exports: {
      ...origin,
      async downloadAsset(input) {
        const url = new URL(input);
        assert.equal(url.origin, 'https://media.invalid');
        const revision = url.searchParams.get('fixture');
        log({ event: 'download', revision, path: url.pathname });
        if (revision === 'rejected') throw new origin.DownloadHttpError(403);
        assert.equal(revision, 'fresh', 'an expired URL must be refreshed before download');
        return {
          body: Readable.from([png.subarray(0, 3), png.subarray(3, 19), png.subarray(19)]),
          contentLength: png.length,
          contentType: 'image/png',
          url: url.href,
        };
      },
    },
  });
}

function page(row) {
  return {
    id: row.page,
    object: 'page',
    parent: { type: 'data_source_id', data_source_id: sourceId },
    last_edited_time: '2026-01-01T00:00:00.000Z',
    in_trash: false,
    properties: {
      Name: {
        id: 'title',
        type: 'title',
        title: [{ type: 'text', text: { content: 'Source ' + row.page } }],
      },
    },
  };
}
function block(row, fresh) {
  const token = fresh ? 'fresh' : row.initial;
  return {
    object: 'block',
    id: row.block,
    type: 'image',
    has_children: false,
    parent: { type: 'page_id', page_id: row.page },
    last_edited_time: '2026-01-01T00:00:00.000Z',
    image: {
      type: 'file',
      file: {
        url: 'https://media.invalid/' + row.block + '.png?fixture=' + token,
        expiry_time: expiry(token === 'expired' ? -60000 : 3600000),
      },
      caption: [],
    },
  };
}
const list = (results) =>
  Response.json({ object: 'list', results, has_more: false, next_cursor: null });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.hostname === 'objects.invalid') {
    assert.equal(caseName, 'cdn');
    const headers = new Headers(init.headers);
    assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /);
    assert.match(
      url.pathname,
      new RegExp('/cas/' + sha.slice(0, 2) + '/' + sha.slice(2, 4) + '/' + sha + '\\.png$'),
    );
    if (init.method === 'HEAD') {
      const bytes = objects.get(url.pathname);
      return new Response(null, {
        status: bytes ? 200 : 404,
        headers: bytes ? { 'content-length': String(bytes.length) } : {},
      });
    }
    assert.equal(init.method, 'PUT');
    const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
    assert.deepEqual(bytes, png);
    assert.equal(headers.get('x-amz-content-sha256'), sha);
    assert.equal(objects.has(url.pathname), false, 'same bytes uploaded twice');
    objects.set(url.pathname, bytes);
    log({ event: 'put', sha });
    return new Response(null, { status: 200 });
  }
  assert.equal(url.origin, 'https://api.notion.com');
  if (caseName !== 'worker') return notion(input, init);
  const path = url.pathname.slice(4);
  if (path === 'data_sources/' + sourceId + '/query') return list(pages.map(page));
  if (path === 'data_sources/' + sourceId) return notion(input, init);
  for (const row of pages) {
    if (path === 'pages/' + row.page) return Response.json(page(row));
    if (path === 'blocks/' + row.page + '/children') return list([block(row, false)]);
    if (path === 'blocks/' + row.block) {
      log({ event: 'refresh', block: row.block });
      return Response.json(block(row, true));
    }
  }
  throw new Error('Unexpected fake Notion path ' + path);
};
