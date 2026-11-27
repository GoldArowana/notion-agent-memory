import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  existsSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NotionClient, schemaProperties } from '../dist/notion/client.js';
import { rawContainer, decodeRawContainer, rawHash } from '../dist/notion/raw-container.js';
import { Store } from '../dist/local-store/store.js';
import { Reader } from '../dist/read/service.js';
import { Writer } from '../dist/write/service.js';
import { RequestArchive } from '../dist/write/request-archive.js';
import { authorityAction } from '../dist/write/authority.js';
import { acquireOsLease } from '../dist/write/os-lock.js';
import { CommandWriteSource } from '../dist/write/command-source.js';
import { MemoryError } from '../dist/domain/model.js';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readBoundedJson } from '../dist/write/input.js';
import { Readable } from 'node:stream';
import { parseEnvelope } from '../dist/write/protocol.js';
import { originForCachePath } from '../dist/write/origin.js';
import { loadConfig } from '../dist/config.js';
import { App } from '../dist/app.js';
import { digest } from '../dist/domain/model.js';

globalThis.fetch = async () => {
  throw new Error('Unexpected real network call');
};
const root = '11111111-1111-4111-8111-111111111111',
  ds = '22222222-2222-4222-8222-222222222222',
  db = '33333333-3333-4333-8333-333333333333';
const input = (markdown) => ({
  title: 'Offline raw fixture',
  kind: 'fact',
  scope: 'offline',
  tags: ['fixture'],
  source: 'Offline test only',
  markdown,
});
const create = (markdown) => ({
  kind: 'create',
  operationId: randomUUID(),
  input: input(markdown),
});
const config = {
  token: 'synthetic-offline-token',
  rootId: root,
  dataSourceId: ds,
  cachePath: ':memory:',
  binding: 'offline',
  writes: true,
  ttlMs: 600000,
  writerAuthorityId: 'offline-authority',
};
const ORIGIN = 'a'.repeat(64);
const envelope = (request, action = 'execute', extra = {}) => ({
  protocol: 1,
  originId: ORIGIN,
  nonce: randomUUID(),
  rootId: root,
  dataSourceId: ds,
  authorityId: 'offline-authority',
  action,
  expiresAt: Date.now() + 110000,
  request,
  ...extra,
});
const signal = () => AbortSignal.timeout(10000);
function fake() {
  const pages = new Map(),
    children = new Map(),
    calls = [];
  let tick = 0,
    lostAppend = false,
    corrupt = false,
    mergeRichText = false;
  const response = (v) => new Response(JSON.stringify(v));
  const props = (value) =>
    Object.fromEntries(
      Object.entries(value).map(([name, p]) => [
        name === 'title' ? 'Name' : name,
        p.title
          ? { title: p.title.map((t) => ({ plain_text: t.text.content })) }
          : p.rich_text
            ? { rich_text: p.rich_text.map((t) => ({ plain_text: t.text.content })) }
            : p,
      ]),
    );
  const touch = (p) => {
    p.last_edited_time = '2026-10-25T00:00:' + String(++tick).padStart(2, '0') + '.000Z';
  };
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname.replace('/v1/', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method, body });
    if (path === `pages/${root}`)
      return response({
        object: 'page',
        id: root,
        last_edited_time: '2026-10-25T00:00:00.000Z',
        in_trash: false,
        is_archived: false,
        parent: { type: 'workspace' },
        properties: {},
      });
    if (path === `data_sources/${ds}`)
      return response({
        parent: { type: 'database_id', database_id: db },
        in_trash: false,
        properties: Object.fromEntries(
          Object.entries(schemaProperties).map(([name, type]) => [
            name,
            { type, ...(name === 'Name' ? { id: 'title' } : {}) },
          ]),
        ),
      });
    if (path === `databases/${db}`)
      return response({ parent: { type: 'page_id', page_id: root }, in_trash: false });
    if (path.endsWith('/query'))
      return response({
        results: body.is_archived
          ? []
          : [...pages.values()].filter(
              (p) =>
                !body.filter ||
                p.properties[body.filter.property].rich_text[0]?.plain_text ===
                  body.filter.rich_text.equals,
            ),
        has_more: false,
        next_cursor: null,
      });
    if (path === 'pages' && init.method === 'POST') {
      const id = randomUUID();
      const page = {
        object: 'page',
        id,
        last_edited_time: '2026-10-25T00:00:00.000Z',
        in_trash: false,
        is_archived: false,
        parent: { type: 'data_source_id', data_source_id: ds },
        properties: props(body.properties),
      };
      pages.set(id, page);
      children.set(id, []);
      return response(page);
    }
    const id = path.split('/')[1];
    if (path.startsWith('pages/')) {
      const p = pages.get(id);
      assert.ok(p, 'known page');
      if (init.method === 'PATCH') {
        p.properties = { ...p.properties, ...props(body.properties) };
        touch(p);
      }
      if (path.endsWith('/markdown'))
        return response({
          markdown: p.legacy ?? 'legacy',
          truncated: false,
          unknown_block_ids: [],
        });
      return response(p);
    }
    if (path.startsWith('blocks/') && path.endsWith('/children')) {
      if (init.method === 'PATCH') {
        const added = body.children.map((block) => ({
          ...block,
          id: randomUUID(),
          has_children: false,
          in_trash: false,
          parent: { type: 'page_id', page_id: id },
        }));
        if (corrupt) added[0].code.rich_text[0].text.content += 'damaged';
        if (mergeRichText)
          for (const block of added) {
            if (block.type !== 'code') continue;
            const content = block.code.rich_text.map((item) => item.text.content).join('');
            block.code.rich_text = [{ type: 'text', text: { content }, plain_text: content }];
          }
        children.get(id).push(...added);
        touch(pages.get(id));
        if (lostAppend) {
          lostAppend = false;
          throw new Error('Lost append response');
        }
        return response({ results: added });
      }
      return response({ results: children.get(id) ?? [], has_more: false, next_cursor: null });
    }
    if (path.startsWith('blocks/') && init.method === 'PATCH') {
      for (const [pageId, blocks] of children) {
        const at = blocks.findIndex((block) => block.id === id);
        if (at >= 0) {
          const block = blocks.splice(at, 1)[0];
          touch(pages.get(pageId));
          return response({ ...block, in_trash: true });
        }
      }
    }
    throw new Error('Unsupported fake request ' + path);
  };
  return {
    pages,
    children,
    calls,
    set lostAppend(value) {
      lostAppend = value;
    },
    set corrupt(value) {
      corrupt = value;
    },
    set mergeRichText(value) {
      mergeRichText = value;
    },
    source: new NotionClient({ token: config.token, rootId: root, dataSourceId: ds }, fetcher, 0),
    mutations: () =>
      calls.filter((c) => c.method === 'PATCH' || (c.path === 'pages' && c.method === 'POST')),
  };
}

test('merged rich-text response supports full legacy-to-raw revise before old-block cleanup', async () => {
  const f = fake(),
    initial = create('# Original legacy body');
  const first = await f.source.execute(initial, signal());
  const page = f.pages.get(first.id),
    oldId = randomUUID();
  page.properties.SchemaVersion = { number: 1 };
  page.legacy = initial.input.markdown;
  f.children.set(first.id, [
    {
      object: 'block',
      id: oldId,
      type: 'heading_1',
      has_children: false,
      in_trash: false,
      heading_1: { rich_text: [{ type: 'text', text: { content: 'Original legacy body' } }] },
    },
  ]);
  const current = (await f.source.snapshot([], signal()))[0];
  const request = {
    kind: 'revise',
    operationId: randomUUID(),
    id: first.id,
    expectedRevision: current.revision,
    input: input('# New body\r\n' + '汉'.repeat(2000)),
  };
  f.mergeRichText = true;
  const result = await f.source.execute(request, signal());
  const final = (await f.source.snapshot([], signal()))[0];
  assert.equal(result.id, first.id);
  assert.equal(final.markdown, request.input.markdown);
  assert.equal(page.properties.SchemaVersion.number, 2);
  assert.equal(page.properties.Status.select.name, 'active');
  assert.equal(f.children.get(first.id).length, 1);
  assert.ok(f.children.get(first.id)[0].code.rich_text[0].text.content.length > 2000);
  assert.equal(
    f.calls.filter((call) => call.path === `blocks/${oldId}` && call.method === 'PATCH').length,
    1,
  );
  assert.equal(f.calls.filter((call) => call.path === 'pages' && call.method === 'POST').length, 1);
});

test('raw code container preserves arbitrary Markdown bytes, surrogate boundaries and CRLF exactly', async () => {
  const markdown =
    '# H1\r\n\r\nC:\\Users\\A B\\run.ps1\nAGENTS.md\nrefresh_memory\n[link](https://example.test)\n```\n  a\n\n b\n```\n    indented\r\n\r\n\tlast\n' +
    '😀'.repeat(2500);
  const f = fake(),
    r = create(markdown);
  const hash = digest(r);
  const receipt = await f.source.execute(r, signal());
  assert.equal(digest(r), hash);
  assert.equal(receipt.verification, undefined);
  const memories = await f.source.snapshot([], signal());
  assert.equal(memories[0].markdown, markdown);
  assert.equal(memories[0].contentEncoding, 'raw-markdown-v2');
  const block = f.children.get(receipt.id)[0];
  assert.ok(block.code.rich_text.every((t) => t.text.content.length <= 2000));
  assert.equal(decodeRawContainer([block], r.operationId, hash), markdown);
  assert.equal(f.pages.get(receipt.id).properties.SchemaVersion.number, 2);
});

test('raw hash mismatch, removed marker and extra children quarantine one page while others stay fresh', async () => {
  const f = fake(),
    a = create('# A'),
    b = create('# B');
  const ra = await f.source.execute(a, signal()),
    rb = await f.source.execute(b, signal());
  const directory = mkdtempSync(join(tmpdir(), 'memory-quarantine-'));
  const path = join(directory, 'cache.sqlite');
  let store = new Store(path, 'quarantine');
  try {
    for (const kind of ['hash', 'marker', 'extra', 'pending']) {
      const block = structuredClone(rawContainer(a));
      block.id = randomUUID();
      block.has_children = false;
      block.in_trash = false;
      if (kind === 'hash') block.code.rich_text[0].text.content = 'corrupt';
      if (kind === 'marker') block.code.caption = [];
      f.children.set(ra.id, kind === 'extra' ? [block, { ...block, id: randomUUID() }] : [block]);
      f.pages.get(ra.id).properties.Status.select.name = kind === 'pending' ? 'updating' : 'active';
      const reader = new Reader(store, f.source);
      await reader.refresh(signal());
      assert.equal(reader.status().stale, false);
      assert.equal(reader.status().degraded, true);
      assert.equal(reader.status().coverage, 'validated-active-only');
      assert.equal((await reader.get(rb.id, signal())).memory.markdown, '# B');
      await assert.rejects(reader.get(ra.id, signal()), { code: 'INCOMPLETE' });
      assert.equal(store.get(ra.id), null);
    }
    store.close();
    store = new Store(path, 'quarantine');
    assert.equal(store.status().quarantined[0].id, ra.id);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('pending lost append is never replayed; exact same-page operator finalization is revision guarded', async () => {
  const f = fake(),
    store = new Store(':memory:', 'pending'),
    writer = new Writer(store, new Reader(store, f.source), f.source);
  const r = create('# raw\r\n\r\n  \tkeep');
  f.lostAppend = true;
  try {
    await assert.rejects(writer.write(r), { code: 'UNCERTAIN' });
    const count = f.mutations().length;
    await assert.rejects(writer.write(r), { code: 'UNCERTAIN' });
    assert.equal(f.mutations().length, count);
    const inspection = await f.source.inspectPending(r, signal());
    assert.equal(inspection.canFinalize, true);
    await assert.rejects(f.source.finalizePending(r, '0'.repeat(64), signal()), {
      code: 'CONFLICT',
    });
    assert.equal(f.mutations().length, count);
    await f.source.finalizePending(r, inspection.pendingRevision, signal());
    const result = await writer.write(r);
    assert.equal(result.id, inspection.pageId);
    assert.equal(store.operation(r.operationId).state, 'complete');
    assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 1);
  } finally {
    store.close();
  }
});

test('authority remembers original committed receipt after another client revises current content', async (t) => {
  if (process.platform !== 'linux') return t.skip('Requires the Linux writer authority');
  const f = fake(),
    store = new Store(':memory:', 'authority'),
    directory = mkdtempSync(join(tmpdir(), 'authority-archive-'));
  const archive = new RequestArchive(directory),
    r = create('# Original');
  try {
    const first = await authorityAction(envelope(r), config, store, f.source, archive, signal());
    const revise = {
      kind: 'revise',
      operationId: randomUUID(),
      id: first.id,
      expectedRevision: first.revision,
      input: input('# Revised'),
    };
    const second = await authorityAction(
      envelope(revise),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    assert.notEqual(first.revision, second.revision);
    const count = f.mutations().length;
    const originalReceipt = await authorityAction(
      envelope(r, 'reconcile'),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    assert.equal(originalReceipt.revision, first.revision);
    assert.equal(originalReceipt.coordinatorReceipt.currentContentVerified, false);
    assert.equal(f.mutations().length, count);
    assert.deepEqual(archive.read(r.operationId), r);
    assert.equal(statSync(join(directory, r.operationId + '.json')).mode & 0o777, 0o600);
    await assert.rejects(
      authorityAction(
        envelope({ ...revise, operationId: randomUUID() }),
        config,
        store,
        f.source,
        archive,
        signal(),
      ),
      { code: 'CONFLICT' },
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown authority reconciliation is read-only and does not adopt legacy journal or payload', async () => {
  const f = fake(),
    store = new Store(':memory:', 'authority'),
    directory = mkdtempSync(join(tmpdir(), 'authority-unknown-'));
  const archive = new RequestArchive(directory),
    r = create('# Legacy record');
  try {
    await f.source.execute(r, signal());
    const count = f.mutations().length;
    const result = await authorityAction(
      envelope(r, 'reconcile'),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    assert.ok(result);
    assert.equal(store.operation(r.operationId), null);
    assert.equal(archive.read(r.operationId), null);
    assert.equal(f.mutations().length, count);
    await assert.rejects(
      authorityAction(
        envelope(r, 'finalize', { pendingRevision: '0'.repeat(64) }),
        config,
        store,
        f.source,
        archive,
        signal(),
      ),
      { code: 'CONFIG' },
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('normal MCP cannot execute direct writes without a coordinator command', async () => {
  const app = new App({ ...config });
  try {
    assert.equal(app.status().writesEnabled, false);
    assert.throws(() => app.requireWriter(), { code: 'CONFIG' });
  } finally {
    await app.close();
  }
  assert.throws(
    () =>
      loadConfig({ MEMORY_WRITER_COMMAND: '["relative"]', MEMORY_WRITER_AUTHORITY_ID: 'offline' }),
    { code: 'CONFIG' },
  );
});

test('real OS flock serializes processes, releases after SIGKILL and leaves no stale Store owner directory', async (t) => {
  if (process.platform !== 'linux') return t.skip('Requires the Linux writer authority');
  const directory = mkdtempSync(join(tmpdir(), 'authority-lock-')),
    path = join(directory, 'journal.sqlite');
  const module = new URL('../dist/write/os-lock.js', import.meta.url).href;
  const storeModule = new URL('../dist/local-store/store.js', import.meta.url).href;
  const script = `import{acquireOsLease}from${JSON.stringify(module)};import{Store}from${JSON.stringify(storeModule)};const p=process.argv[1];const lease=await acquireOsLease(p+'.authority-flock',AbortSignal.timeout(10000));const s=new Store(p,'cross-process',lease);console.log('ready');await new Promise(r=>setTimeout(r,Number(process.argv[2])));s.close();lease.release();`;
  const start = (delay) =>
    spawn(process.execPath, ['--input-type=module', '-e', script, path, String(delay)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const ready = (child) =>
    new Promise((resolve, reject) => {
      let text = '';
      child.stdout.on('data', (chunk) => {
        text += chunk;
        if (text.includes('ready')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (!text.includes('ready')) reject(new Error('not ready ' + code));
      });
    });
  const done = (child) => new Promise((resolve) => child.once('exit', resolve));
  const first = start(10000);
  try {
    await ready(first);
    const second = start(20);
    let entered = false;
    const enteredPromise = ready(second).then(() => {
      entered = true;
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(entered, false);
    first.kill('SIGKILL');
    await enteredPromise;
    await done(second);
    assert.equal(existsSync(path + '.lock'), false);
    const lease = await acquireOsLease(path + '.authority-flock', signal());
    const store = new Store(path, 'cross-process', lease);
    store.close();
    lease.release();
  } finally {
    first.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('ordinary Store owner lease releases after kill, preserves unresolved journal and rejects old directory locks', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ordinary-lease-')),
    path = join(directory, 'cache.sqlite'),
    id = randomUUID();
  const module = new URL('../dist/local-store/store.js', import.meta.url).href;
  const script = `import{Store}from${JSON.stringify(module)};const s=new Store(process.argv[1],'ordinary');s.begin(process.argv[2],'h');console.log('ready');await new Promise(r=>setTimeout(r,20000));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, path, id], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', () => resolve());
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code) reject(new Error('child failed'));
    });
  });
  try {
    await ready;
    assert.throws(() => new Store(path, 'ordinary'), { code: 'STORAGE' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    const reopened = new Store(path, 'ordinary');
    assert.equal(reopened.operation(id).state, 'pending');
    reopened.close();
    assert.equal(existsSync(path + '.lock'), false);
    mkdirSync(path + '.lock');
    writeFileSync(join(path + '.lock', 'owner.json'), 'old-owner-remains');
    assert.throws(() => new Store(path, 'ordinary'), { code: 'STORAGE' });
    assert.equal(readFileSync(join(path + '.lock', 'owner.json'), 'utf8'), 'old-owner-remains');
  } finally {
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('only a bound authority no-mutation proof produces a durable rejected local operation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-proof-')),
    counter = join(directory, 'calls');
  const script = `import{appendFileSync}from'node:fs';let s='';for await(const c of process.stdin)s+=c;const e=JSON.parse(s);appendFileSync(process.argv[1],e.action+'\\n');const b={protocol:1,originId:e.originId,nonce:e.nonce,authorityId:e.authorityId,rootId:e.rootId,dataSourceId:e.dataSourceId,action:e.action,requestHash:(await import('node:crypto')).createHash('sha256').update(JSON.stringify(e.request,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x)).digest('hex')};if(e.action==='reconcile')console.log(JSON.stringify({...b,ok:true,result:null}));else console.log(JSON.stringify({...b,...(process.argv[2]==='tampered'?{nonce:'wrong'}:{}),ok:false,error:{code:'CONFLICT',message:'Fresh revision differs; no mutation.',mutationStarted:false}}));`;
  for (const mode of ['bound', 'tampered']) {
    const store = new Store(':memory:', 'proof-' + mode),
      r = create('# proof');
    const source = new CommandWriteSource({
      command: [process.execPath, '--input-type=module', '-e', script, counter, mode],
      authorityId: 'offline-authority',
      originId: ORIGIN,
      rootId: root,
      dataSourceId: ds,
    });
    const writer = new Writer(store, new Reader(store, { snapshot: async () => [] }), source);
    try {
      await assert.rejects(writer.write(r), { code: mode === 'bound' ? 'CONFLICT' : 'UNCERTAIN' });
      assert.equal(
        store.operation(r.operationId).state,
        mode === 'bound' ? 'rejected' : 'uncertain',
      );
      const before = readFileSync(counter, 'utf8');
      await assert.rejects(writer.write(r), { code: mode === 'bound' ? 'CONFLICT' : 'UNCERTAIN' });
      if (mode === 'bound') assert.equal(readFileSync(counter, 'utf8'), before);
    } finally {
      store.close();
    }
  }
  rmSync(directory, { recursive: true, force: true });
});

test('unbound local conflict is never assumed to prove no mutation', async () => {
  const store = new Store(':memory:', 'unbound'),
    r = create('# test');
  const writer = new Writer(store, new Reader(store, { snapshot: async () => [] }), {
    reconcile: async () => null,
    execute: async () => {
      throw new MemoryError('CONFLICT', 'Unbound local conflict');
    },
  });
  try {
    await assert.rejects(writer.write(r), { code: 'CONFLICT' });
    assert.equal(store.operation(r.operationId).state, 'uncertain');
  } finally {
    store.close();
  }
});

test('legacy helper reads original journal with an old lock present and never changes journal or owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-readonly-')),
    path = join(directory, 'original.sqlite'),
    r = create('# old');
  const env = {
    PATH: process.env.PATH,
    NOTION_TOKEN: config.token,
    NOTION_ROOT_ID: root,
    NOTION_DATA_SOURCE_ID: ds,
    MEMORY_CACHE_PATH: path,
    MEMORY_LEGACY_RECONCILE_ONLY: 'true',
  };
  const original = new Store(path, loadConfig(env).binding);
  original.begin(r.operationId, digest(r));
  original.uncertain(r.operationId);
  original.close();
  mkdirSync(path + '.lock');
  const owner = join(path + '.lock', 'owner.json');
  writeFileSync(owner, 'preserved legacy owner');
  const hook = join(directory, 'offline.mjs');
  writeFileSync(hook, "globalThis.fetch=async()=>{throw new Error('Offline test; no network')};");
  const packet = envelope(r, 'reconcile', { originId: originForCachePath(path) });
  const hash = () => createHash('sha256').update(readFileSync(path)).digest('hex');
  const before = hash();
  const child = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(hook).href,
      fileURLToPath(new URL('../dist/write/legacy-reconcile.js', import.meta.url)),
    ],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  const finished = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end(JSON.stringify(packet));
  try {
    assert.equal(await finished, 0);
    const reply = JSON.parse(output);
    assert.equal(reply.mode, 'legacy-reconcile-only');
    assert.equal(reply.journalUnchanged, true);
    assert.equal(reply.journalState, 'uncertain');
    assert.equal(reply.currentVerified, false);
    assert.equal(hash(), before);
    assert.equal(readFileSync(owner, 'utf8'), 'preserved legacy owner');
  } finally {
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('same-revision authority loser is rejected before journaling or any Notion mutation', async (t) => {
  if (process.platform !== 'linux') return t.skip('Requires the Linux writer authority');
  const f = fake(),
    store = new Store(':memory:', 'race'),
    directory = mkdtempSync(join(tmpdir(), 'authority-race-')),
    archive = new RequestArchive(directory);
  try {
    const original = await authorityAction(
      envelope(create('# before')),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    const a = {
      kind: 'revise',
      operationId: randomUUID(),
      id: original.id,
      expectedRevision: original.revision,
      input: input('# winner'),
    };
    const b = { ...a, operationId: randomUUID(), input: input('# loser') };
    await authorityAction(envelope(a), config, store, f.source, archive, signal());
    const count = f.mutations().length,
      execution = { mutationStarted: false };
    await assert.rejects(
      authorityAction(envelope(b), config, store, f.source, archive, signal(), execution),
      { code: 'CONFLICT' },
    );
    assert.equal(execution.mutationStarted, false);
    assert.equal(store.operation(b.operationId), null);
    assert.equal(archive.read(b.operationId), null);
    assert.equal(f.mutations().length, count);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('crash gap after remote commit is reconciled before a later authority revision', async (t) => {
  if (process.platform !== 'linux') return t.skip('Requires the Linux writer authority');
  const f = fake(),
    store = new Store(':memory:', 'crash-gap'),
    directory = mkdtempSync(join(tmpdir(), 'authority-gap-')),
    archive = new RequestArchive(directory);
  const original = create('# original crash gap');
  try {
    archive.save(original, ORIGIN);
    store.begin(original.operationId, digest(original));
    const committed = await f.source.execute(original, signal());
    store.uncertain(original.operationId);
    const revise = {
      kind: 'revise',
      operationId: randomUUID(),
      id: committed.id,
      expectedRevision: committed.revision,
      input: input('# changed later'),
    };
    await authorityAction(envelope(revise), config, store, f.source, archive, signal());
    assert.equal(store.operation(original.operationId).state, 'complete');
    const count = f.mutations().length;
    const prior = await authorityAction(
      envelope(original, 'reconcile'),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    assert.equal(prior.revision, committed.revision);
    assert.equal(prior.coordinatorReceipt.currentContentVerified, false);
    assert.equal(f.mutations().length, count);
    assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('malformed raw Unicode is rejected before authority journals or creates a page', async () => {
  const f = fake(),
    store = new Store(':memory:', 'unicode'),
    directory = mkdtempSync(join(tmpdir(), 'authority-unicode-')),
    archive = new RequestArchive(directory),
    r = create('bad\ud800');
  try {
    await assert.rejects(authorityAction(envelope(r), config, store, f.source, archive, signal()), {
      code: 'INVALID_INPUT',
    });
    assert.equal(f.mutations().length, 0);
    assert.equal(store.operation(r.operationId), null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('UTF-8 request/hash survive every byte boundary, including Han and emoji above 64KiB', async () => {
  const small = envelope(create('京东云😀\r\n中文'));
  const bytes = Buffer.from(JSON.stringify(small));
  for (let split = 0; split <= bytes.length; split++) {
    const value = parseEnvelope(
      await readBoundedJson(Readable.from([bytes.subarray(0, split), bytes.subarray(split)])),
    );
    assert.equal(digest(value.request), digest(small.request));
    assert.equal(value.request.input.markdown, small.request.input.markdown);
  }
  const large = envelope(create('中文😀\r\n'.repeat(7000)));
  const all = Buffer.from(JSON.stringify(large));
  assert.ok(all.length > 65536);
  const chunks = [];
  for (let at = 0; at < all.length; at += 17) chunks.push(all.subarray(at, at + 17));
  const value = parseEnvelope(await readBoundedJson(Readable.from(chunks)));
  assert.equal(digest(value.request), digest(large.request));
  assert.equal(value.request.input.markdown, large.request.input.markdown);
  await assert.rejects(readBoundedJson(Readable.from([Buffer.from([0xff])])), {
    code: 'INVALID_INPUT',
  });
  await assert.rejects(readBoundedJson(Readable.from([all]), 100), { code: 'INVALID_INPUT' });
});

test('raw operation UUID retains the accepted unhyphenated original form and digest', () => {
  const r = create('# UUID');
  r.operationId = r.operationId.replaceAll('-', '');
  assert.equal(decodeRawContainer([rawContainer(r)], r.operationId, digest(r)), r.input.markdown);
});

test('central operation cannot be reconciled, replayed, inspected or finalized by a different original journal', async (t) => {
  if (process.platform !== 'linux') return t.skip('Requires the Linux writer authority');
  const f = fake(),
    store = new Store(':memory:', 'origins'),
    directory = mkdtempSync(join(tmpdir(), 'authority-origin-')),
    archive = new RequestArchive(directory),
    r = create('# Original device only');
  try {
    const original = await authorityAction(envelope(r), config, store, f.source, archive, signal());
    const count = f.mutations().length;
    for (const action of ['execute', 'reconcile', 'inspect', 'finalize']) {
      const execution = { mutationStarted: false };
      await assert.rejects(
        authorityAction(
          envelope(r, action, { originId: 'b'.repeat(64), pendingRevision: '0'.repeat(64) }),
          config,
          store,
          f.source,
          archive,
          signal(),
          execution,
        ),
        (error) => error.code === 'CONFLICT' && error.message.includes('ORIGIN/JOURNAL_MISMATCH'),
      );
      assert.equal(execution.mutationStarted, false);
    }
    const sameOrigin = await authorityAction(
      envelope(r, 'reconcile'),
      config,
      store,
      f.source,
      archive,
      signal(),
    );
    assert.equal(sameOrigin.revision, original.revision);
    assert.equal(sameOrigin.coordinatorReceipt.originId, ORIGIN);
    assert.equal(f.mutations().length, count);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an empty local journal cannot adopt a legacy receipt; its original journal can reconcile read-only', async () => {
  const r = create('# Legacy receipt'),
    result = { id: randomUUID(), revision: 'f'.repeat(64), archived: false };
  let executions = 0;
  const source = {
    requiresOriginalJournalForLegacy: true,
    reconcile: async () => result,
    execute: async () => {
      executions++;
      return result;
    },
  };
  const fresh = new Store(':memory:', 'new-journal'),
    original = new Store(':memory:', 'original-journal');
  try {
    const make = (store) =>
      new Writer(store, new Reader(store, { snapshot: async () => [] }), source);
    await assert.rejects(
      make(fresh).write(r),
      (error) => error.code === 'CONFLICT' && error.message.includes('ORIGIN/JOURNAL_MISMATCH'),
    );
    assert.equal(fresh.operation(r.operationId), null);
    original.begin(r.operationId, digest(r));
    original.uncertain(r.operationId);
    assert.equal((await make(original).write(r)).revision, result.revision);
    assert.equal(original.operation(r.operationId).state, 'complete');
    assert.equal(executions, 0);
  } finally {
    fresh.close();
    original.close();
  }
});

test('private authority execute also refuses to import an unknown legacy Notion operation', async () => {
  const f = fake(),
    store = new Store(':memory:', 'no-import'),
    directory = mkdtempSync(join(tmpdir(), 'authority-no-import-')),
    archive = new RequestArchive(directory),
    r = create('# old source fact');
  try {
    await f.source.execute(r, signal());
    const count = f.mutations().length,
      execution = { mutationStarted: false };
    await assert.rejects(
      authorityAction(envelope(r), config, store, f.source, archive, signal(), execution),
      (error) => error.code === 'CONFLICT' && error.message.includes('ORIGIN/JOURNAL_MISMATCH'),
    );
    assert.equal(execution.mutationStarted, false);
    assert.equal(store.operation(r.operationId), null);
    assert.equal(archive.read(r.operationId), null);
    assert.equal(f.mutations().length, count);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('blank Status and invalid Type rows are isolated while a valid active record remains fresh', async () => {
  const f = fake(),
    bad = await f.source.execute(create('# bad row'), signal()),
    good = await f.source.execute(create('# good row'), signal());
  const original = structuredClone(f.pages.get(bad.id).properties),
    store = new Store(':memory:', 'blank-row'),
    reader = new Reader(store, f.source);
  try {
    for (const key of ['Status', 'Type']) {
      f.pages.get(bad.id).properties = structuredClone(original);
      f.pages.get(bad.id).properties[key] = { select: null };
      await reader.refresh(signal());
      assert.equal(reader.status().stale, false);
      assert.equal(reader.status().degraded, true);
      assert.equal(reader.status().quarantined[0].id, bad.id);
      assert.equal(reader.status().quarantined[0].reason, 'unsupported-content');
      assert.equal((await reader.get(good.id, signal())).memory.markdown, '# good row');
      await assert.rejects(reader.get(bad.id, signal()), { code: 'INCOMPLETE' });
    }
  } finally {
    store.close();
  }
});

test('RPC success requires a boolean and a complete committed receipt bound to original origin and request', async () => {
  const script = `let text='';for await(const c of process.stdin)text+=c;const e=JSON.parse(text),{createHash}=await import('node:crypto');const h=createHash('sha256').update(JSON.stringify(e.request,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x)).digest('hex');const base={protocol:1,nonce:e.nonce,originId:e.originId,authorityId:e.authorityId,rootId:e.rootId,dataSourceId:e.dataSourceId,action:e.action,requestHash:h};const result={id:'44444444-4444-4444-8444-444444444444',revision:'f'.repeat(64),archived:false,coordinatorReceipt:{originId:e.originId,authorityId:e.authorityId,operationId:e.request.operationId,requestHash:h,committedRevision:'f'.repeat(64),currentContentVerified:false}};const m=process.argv[1];if(m==='missing')delete result.coordinatorReceipt;else if(m==='origin')result.coordinatorReceipt.originId='b'.repeat(64);else if(m==='hash')result.coordinatorReceipt.requestHash='0'.repeat(64);else if(m==='revision')result.coordinatorReceipt.committedRevision='0'.repeat(64);else if(m==='authority')result.coordinatorReceipt.authorityId='foreign';else if(m==='operation')result.coordinatorReceipt.operationId='55555555-5555-4555-8555-555555555555';else if(m==='current')result.coordinatorReceipt.currentContentVerified=true;console.log(JSON.stringify({...base,ok:m==='string'?'true':true,result}));`;
  for (const mode of [
    'good',
    'string',
    'missing',
    'origin',
    'hash',
    'revision',
    'authority',
    'operation',
    'current',
  ]) {
    const r = create('# receipt'),
      source = new CommandWriteSource({
        command: [process.execPath, '--input-type=module', '-e', script, mode],
        authorityId: 'offline-authority',
        originId: ORIGIN,
        rootId: root,
        dataSourceId: ds,
      });
    if (mode === 'good')
      assert.equal((await source.execute(r, signal())).coordinatorReceipt.originId, ORIGIN);
    else await assert.rejects(source.execute(r, signal()), { code: 'UNCERTAIN' });
  }
});
