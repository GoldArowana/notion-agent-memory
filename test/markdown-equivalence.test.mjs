import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
globalThis.fetch = async () => {
  throw new Error('Unexpected live network request');
};
const { NotionClient, schemaProperties } = await import('../dist/notion/client.js');
const { canonicalMarkdown, compareMarkdown, prepareMarkdown } =
  await import('../dist/notion/markdown-equivalence.js');
const { Writer } = await import('../dist/write/service.js');
const { Store } = await import('../dist/local-store/store.js');
const { digest } = await import('../dist/domain/model.js');

const ids = {
  root: '11111111-1111-4111-8111-111111111111',
  source: '22222222-2222-4222-8222-222222222222',
  database: '33333333-3333-4333-8333-333333333333',
  page: '44444444-4444-4444-8444-444444444444',
  operation: '55555555-5555-4555-8555-555555555555',
};
function request(markdown = '# Body heading\n\nA paragraph.\n\n- One\n- Two\n') {
  return {
    operationId: ids.operation,
    kind: 'create',
    input: {
      title: 'Separate page Name',
      kind: 'fact',
      scope: 'synthetic:offline',
      tags: ['synthetic', 'offline'],
      source: 'offline unit fixture; not a user memory',
      markdown,
    },
  };
}
function fakeNotion({
  rendered = '# Body heading\nA paragraph.\n- One\n- Two',
  titleId = 'title',
  omitTitleId = false,
  existing,
  failAfter,
  warningOnMarkdown = false,
  corruptCreated,
} = {}) {
  let page = existing;
  let markdown = existing ? rendered : '';
  const calls = [];
  const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const basePage = (id, parent, properties = {}) => ({
    object: 'page',
    id,
    parent,
    properties,
    last_edited_time: '2026-10-25T00:00:00.000Z',
    in_trash: false,
    is_archived: false,
  });
  const rich = (property) => ({
    ...property,
    ...(property.title
      ? { title: property.title.map((x) => ({ plain_text: x.text.content })) }
      : {}),
    ...(property.rich_text
      ? { rich_text: property.rich_text.map((x) => ({ plain_text: x.text.content })) }
      : {}),
  });
  const normalize = (properties) =>
    Object.fromEntries(
      Object.entries(properties).map(([name, value]) => [
        name === 'title' ? 'Name' : name,
        rich(value),
      ]),
    );
  const fetcher = async (url, options) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace('/v1/', '');
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    calls.push({ path, method: options.method, body });
    if (path.startsWith('blocks/'))
      return response({ results: [], has_more: false, next_cursor: null });
    if (path === `pages/${ids.root}`) return response(basePage(ids.root, { type: 'workspace' }));
    if (path === `data_sources/${ids.source}`)
      return response({
        parent: { type: 'database_id', database_id: ids.database },
        in_trash: false,
        properties: Object.fromEntries(
          Object.entries(schemaProperties).map(([name, type]) => [
            name,
            { type, ...(name === 'Name' && !omitTitleId ? { id: titleId } : {}) },
          ]),
        ),
      });
    if (path === `databases/${ids.database}`)
      return response({
        parent: { type: 'page_id', page_id: ids.root },
        in_trash: false,
      });
    if (path === 'pages' && options.method === 'POST') {
      page = basePage(
        ids.page,
        { type: 'data_source_id', data_source_id: ids.source },
        normalize(body.properties),
      );
      // The live canary showed that POST can extract H1 even with title ID.
      // Empty pending creation avoids relying on that undocumented distinction.
      markdown = Object.hasOwn(body, 'markdown') ? rendered.replace(/^# [^\n]*\n?/, '') : '';
      if (corruptCreated === 'source') page.parent.data_source_id = ids.root;
      if (corruptCreated === 'marker')
        page.properties.CreationOperationHash.rich_text = [{ plain_text: 'wrong' }];
      if (failAfter === 'post') throw new Error('Connection lost after pending page creation');
      return response(page);
    }
    if (path === `data_sources/${ids.source}/query`)
      return response({
        results: page && !body.is_archived ? [page] : [],
        has_more: false,
        next_cursor: null,
      });
    if (path === `pages/${ids.page}/markdown`) {
      if (options.method === 'PATCH') {
        assert.equal(page.properties.Status.select.name, 'updating');
        assert.equal(body.markdown_version, 'v1');
        markdown = rendered;
        if (failAfter === 'markdown') throw new Error('Connection lost after Markdown replacement');
      } else assert.equal(parsed.searchParams.get('markdown_version'), 'v1');
      return response({
        markdown,
        truncated: false,
        unknown_block_ids: [],
        ...(warningOnMarkdown && options.method === 'PATCH'
          ? { warnings: [{ code: 'synthetic-warning' }] }
          : {}),
      });
    }
    if (path === `pages/${ids.page}`) {
      if (options.method === 'PATCH') {
        assert.equal(page.properties.Status.select.name, 'updating');
        if (failAfter === 'before-activate') return response({}, 503);
        page.properties = { ...page.properties, ...normalize(body.properties) };
        if (failAfter === 'activate') throw new Error('Connection lost after final activation');
      }
      return response(page);
    }
    throw new Error('Unexpected offline request: ' + path);
  };
  return {
    calls,
    fetcher,
    get page() {
      return page;
    },
    set page(value) {
      page = value;
    },
    get markdown() {
      return markdown;
    },
    client: new NotionClient(
      {
        rootId: ids.root,
        dataSourceId: ids.source,
        token: 'synthetic-token-not-live',
        writeEncoding: 'legacy-markdown',
      },
      fetcher,
      0,
    ),
    creates: () => calls.filter((x) => x.path === 'pages' && x.method === 'POST'),
    mutations: () =>
      calls.filter((x) => x.method === 'PATCH' || (x.path === 'pages' && x.method === 'POST')),
  };
}

test('exact ordinary Markdown is not labelled normalized', () => {
  assert.deepEqual(compareMarkdown('# H\nP', '# H\nP'), {
    equal: true,
    exact: true,
    normalization: [],
  });
});
test('documented block separators, outside-code CRLF and final LF compare equal', () => {
  const result = compareMarkdown('\r\n# H\r\n\r\nP\r\n\r\n- one\r\n', '# H\nP\n- one');
  assert.equal(result.equal, true);
  assert.equal(result.exact, false);
});
test('leading H1 is never discarded by reconciliation', () => {
  assert.equal(compareMarkdown('# H\n\nP', 'P').equal, false);
});
test('real word changes outside code remain unequal', () => {
  assert.equal(compareMarkdown('A\n\nB', 'A\nChanged B').equal, false);
});
test('whitespace-only lines remain byte-sensitive', () => {
  assert.notEqual(canonicalMarkdown('A\n  \nB'), canonicalMarkdown('A\n\nB'));
});
test('nonblank indentation and trailing spaces remain byte-sensitive', () => {
  assert.equal(compareMarkdown('A  \nB', 'A\nB').equal, false);
  assert.equal(compareMarkdown('\t- A\nB', '- A\nB').equal, false);
});
test('backtick fenced body blank lines are preserved', () => {
  assert.equal(compareMarkdown('```js\na\n\nb\n```', '```js\na\nb\n```').equal, false);
});
test('fenced code CRLF is not normalized', () => {
  assert.equal(compareMarkdown('```\na\r\n```', '```\na\n```').equal, false);
});
test('tilde fences and nested indentation protect body whitespace', () => {
  assert.equal(
    compareMarkdown('\t~~~~py\n\tpass\n\n\t~~~~', '\t~~~~py\n\tpass\n\t~~~~').equal,
    false,
  );
});
test('shorter closing fence does not end a longer fence', () => {
  assert.equal(compareMarkdown('````\na\n```\n\nb\n````', '````\na\n```\nb\n````').equal, false);
});
test('unclosed fence final newline remains sensitive', () => {
  assert.equal(compareMarkdown('```\na\n', '```\na').equal, false);
});
test('explicit empty-block tokens are not discarded', () => {
  assert.equal(compareMarkdown('A\n<empty-block/>\nB', 'A\nB').equal, false);
});
test('two-phase create preserves H1 and publishes only after body verification, with a normalization warning', async () => {
  const f = fakeNotion();
  const r = request();
  const originalDigest = digest(r);
  const result = await f.client.execute(r, new AbortController().signal);
  assert.equal(f.creates().length, 1);
  const create = f.creates()[0].body;
  assert.ok(Object.hasOwn(create.properties, 'title'));
  assert.ok(!Object.hasOwn(create.properties, 'Name'));
  assert.equal(Object.hasOwn(create, 'markdown'), false);
  assert.equal(Object.hasOwn(create, 'markdown_version'), false);
  assert.equal(create.properties.Status.select.name, 'updating');
  assert.equal(f.mutations().length, 3);
  const [pending, bodyPatch, activation] = f.mutations();
  assert.equal(pending.method, 'POST');
  assert.equal(bodyPatch.body.replace_content.new_str, r.input.markdown);
  assert.equal(activation.body.properties.Status.select.name, 'active');
  assert.equal(f.markdown.startsWith('# Body heading'), true);
  assert.equal(create.properties.CreationOperationHash.rich_text[0].text.content, originalDigest);
  assert.equal(create.properties.CreationOperationId.rich_text[0].text.content, r.operationId);
  assert.equal(digest(r), originalDigest);
  assert.equal(result.verification.exact, false);
  assert.equal(result.verification.mode, 'notion-v1-block-normalization');
  assert.equal(result.verification.codeWhitespacePreserved, true);
});
test('exact create preserves the original receipt shape', async () => {
  const r = request('# H\nP');
  const f = fakeNotion({ rendered: r.input.markdown });
  const result = await f.client.execute(r, new AbortController().signal);
  assert.deepEqual(Object.keys(result).sort(), ['archived', 'id', 'revision']);
});
test('wrong title property ID fails before a page mutation', async () => {
  const f = fakeNotion({ titleId: 'wrong' });
  await assert.rejects(
    f.client.execute(request(), new AbortController().signal),
    (e) => e.code === 'CONFIG',
  );
  assert.equal(f.creates().length, 0);
});
test('missing title property ID fails before a page mutation', async () => {
  const f = fakeNotion({ omitTitleId: true });
  await assert.rejects(
    f.client.execute(request(), new AbortController().signal),
    (e) => e.code === 'CONFIG',
  );
  assert.equal(f.creates().length, 0);
});
test('old operation with extracted H1 stays uncertain and is never recreated', async () => {
  const f = fakeNotion();
  const r = request();
  await f.client.execute(r, new AbortController().signal);
  const legacy = fakeNotion({
    existing: f.page,
    rendered: 'A paragraph.\n- One\n- Two',
  });
  await assert.rejects(
    legacy.client.reconcile(r, new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
  assert.equal(legacy.creates().length, 0);
});
test('metadata mutation is not accepted as Markdown normalization', async () => {
  const f = fakeNotion();
  const r = request();
  await f.client.execute(r, new AbortController().signal);
  f.page.properties.Source.rich_text = [{ plain_text: 'Changed source' }];
  await assert.rejects(
    f.client.reconcile(r, new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
});
test('fenced whitespace loss still produces UNCERTAIN through the real client', async () => {
  const f = fakeNotion({ rendered: '```js\na\nb\n```' });
  await assert.rejects(
    f.client.execute(request('```js\na\n\nb\n```'), new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
});
test('Writer journal keeps original hash and same-ID replay does not mutate again', async () => {
  const f = fakeNotion();
  const store = new Store(':memory:', 'offline-binding');
  const reader = { invalidate() {}, beginWrite() {}, endWrite() {} };
  const writer = new Writer(store, reader, f.client);
  try {
    const r = request();
    const result = await writer.write(r);
    assert.equal(store.operation(r.operationId).hash, digest(r));
    assert.equal(store.operation(r.operationId).state, 'complete');
    assert.deepEqual(await writer.write(r), result);
    assert.equal(f.creates().length, 1);
    await assert.rejects(
      writer.write({ ...r, input: { ...r.input, title: 'Changed title' } }),
      (e) => e.code === 'CONFLICT',
    );
    assert.equal(f.creates().length, 1);
  } finally {
    store.close();
  }
});

for (const phase of ['post', 'markdown', 'before-activate']) {
  test(`interruption at ${phase} keeps pending state and never repeats a mutation`, async () => {
    const f = fakeNotion({ failAfter: phase });
    const store = new Store(':memory:', 'offline-pending-' + phase);
    const writer = new Writer(store, { invalidate() {}, beginWrite() {}, endWrite() {} }, f.client);
    const r = request();
    try {
      await assert.rejects(writer.write(r), (e) => e.code === 'UNCERTAIN');
      const mutations = f.mutations().length;
      assert.equal(f.creates().length, 1);
      assert.equal(f.page.properties.Status.select.name, 'updating');
      assert.equal(store.operation(r.operationId).state, 'uncertain');
      assert.equal(store.operation(r.operationId).hash, digest(r));
      await assert.rejects(writer.write(r), (e) => e.code === 'UNCERTAIN');
      assert.equal(f.mutations().length, mutations);
      assert.equal(f.creates().length, 1);
      assert.deepEqual(await f.client.snapshot([], new AbortController().signal), []);
      assert.equal(f.client.snapshotDiagnostics().quarantined[0].reason, 'pending-operation');
    } finally {
      store.close();
    }
  });
}

test('lost final activation response reconciles read-only without another POST or PATCH', async () => {
  const f = fakeNotion({ failAfter: 'activate' });
  const store = new Store(':memory:', 'offline-lost-activation');
  const writer = new Writer(store, { invalidate() {}, beginWrite() {}, endWrite() {} }, f.client);
  try {
    const r = request();
    const result = await writer.write(r);
    assert.equal(result.id, ids.page);
    assert.equal(f.mutations().length, 3);
    assert.equal(store.operation(r.operationId).state, 'complete');
    assert.equal(f.page.properties.Status.select.name, 'active');
    assert.deepEqual(await writer.write(r), result);
    assert.equal(f.mutations().length, 3);
  } finally {
    store.close();
  }
});

for (const mode of ['source', 'marker']) {
  test(`unexpected created-page ${mode} stops before any body or activation PATCH`, async () => {
    const f = fakeNotion({ corruptCreated: mode });
    await assert.rejects(
      f.client.execute(request(), new AbortController().signal),
      (e) => e.code === 'UNCERTAIN',
    );
    assert.equal(f.creates().length, 1);
    assert.equal(f.mutations().length, 1);
    assert.equal(f.page.properties.Status.select.name, 'updating');
  });
}

test('Markdown warning blocks activation and preserves pending status', async () => {
  const f = fakeNotion({ warningOnMarkdown: true });
  await assert.rejects(
    f.client.execute(request(), new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
  assert.equal(f.mutations().length, 2);
  assert.equal(f.page.properties.Status.select.name, 'updating');
});

test('nonblank content loss blocks activation rather than publishing an active partial page', async () => {
  const f = fakeNotion({ rendered: 'A paragraph.\n- One\n- Two' });
  await assert.rejects(
    f.client.execute(request(), new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
  assert.equal(f.mutations().length, 2);
  assert.equal(f.page.properties.Status.select.name, 'updating');
});

const windowsFixture = JSON.parse(
  readFileSync(new URL('./fixtures/windows-path-roundtrip.json', import.meta.url), 'utf8'),
);
const literalPath = String.raw`C:\Users\Example\Tools\Sync-Notes.ps1`;

test('synthetic Windows .ps1 path fixture is preserved using code delimiters only', () => {
  const prepared = prepareMarkdown(windowsFixture.expectedMarkdown);
  assert.equal(
    prepared,
    windowsFixture.expectedMarkdown.replace(literalPath, '`' + literalPath + '`'),
  );
  assert.equal(prepareMarkdown(prepared), prepared);
  assert.equal(
    compareMarkdown(windowsFixture.expectedMarkdown, windowsFixture.afterMarkdown).equal,
    true,
  );
  assert.ok(
    compareMarkdown(
      windowsFixture.expectedMarkdown,
      windowsFixture.afterMarkdown,
    ).normalization.includes('windows-absolute-path-code-protection'),
  );
});

test('simulated autolink path corruption and truncated extension must never compare equal', () => {
  assert.equal(
    compareMarkdown(windowsFixture.expectedMarkdown, windowsFixture.beforeMarkdown).equal,
    false,
  );
  for (const altered of [
    literalPath.slice(0, -1),
    literalPath.replace('Example', 'Other'),
    literalPath.replaceAll('\\', ''),
    literalPath.replace('\\Users', '\\\\Users'),
  ]) {
    assert.equal(
      compareMarkdown(
        windowsFixture.expectedMarkdown,
        windowsFixture.afterMarkdown.replace(literalPath, altered),
      ).equal,
      false,
    );
  }
});

test('path code delimiters may not be stripped generally or removed by the server', () => {
  assert.equal(compareMarkdown('Run `important-command`', 'Run important-command').equal, false);
  assert.equal(compareMarkdown(literalPath, literalPath).equal, false);
  assert.equal(compareMarkdown('`' + literalPath + '`', literalPath).equal, false);
});

test('existing inline, multiline, double-backtick, fenced and indented code remain untouched', () => {
  for (const input of [
    '`' + literalPath + '`',
    '``x` ' + literalPath + '``',
    '`first\n' + literalPath + '\nlast`',
    '```powershell\r\n' + literalPath + '\r\n\r\n```',
    '~~~~\n' + literalPath + '\n~~~\n' + literalPath + '\n~~~~',
    '    ' + literalPath + '\n\t' + literalPath,
  ])
    assert.equal(prepareMarkdown(input), input);
});

test('multiline inline-code blank lines and CRLF remain byte-sensitive', () => {
  assert.equal(compareMarkdown('`a\n\nb`', '`a\nb`').equal, false);
  assert.equal(compareMarkdown('`a\r\nb`', '`a\nb`').equal, false);
  assert.equal(compareMarkdown('``a`\n\nb``', '``a`\nb``').equal, false);
});

test('bare multiple paths retain every character and exclude surrounding punctuation', () => {
  const text = String.raw`启动器：C:\工具\run.ps1。 Next: d:\test\a.py, end.`;
  assert.equal(prepareMarkdown(text), '启动器：`C:\\工具\\run.ps1`。 Next: `d:\\test\\a.py`, end.');
  const escapedOpening = '\\` ' + literalPath;
  assert.equal(prepareMarkdown(escapedOpening), '\\` `' + literalPath + '`');
});

test('link destinations, URLs and embedded drive-like words are not guessed as bare paths', () => {
  for (const text of [
    '[label](' + literalPath + ')',
    'https://example/' + literalPath,
    'word' + literalPath,
  ])
    assert.equal(prepareMarkdown(text), text);
});

test('create sends protected text but retains original operation hash and explicit warning', async () => {
  const r = request(windowsFixture.expectedMarkdown);
  const originalDigest = digest(r);
  const f = fakeNotion({ rendered: windowsFixture.afterMarkdown });
  const result = await f.client.execute(r, new AbortController().signal);
  assert.equal(f.mutations()[1].body.replace_content.new_str, prepareMarkdown(r.input.markdown));
  assert.equal(
    f.creates()[0].body.properties.CreationOperationHash.rich_text[0].text.content,
    originalDigest,
  );
  assert.equal(digest(r), originalDigest);
  assert.equal(result.verification.mode, 'notion-v1-literal-path-protection');
  assert.match(result.verification.warning, /Windows absolute paths.*inline code/);
  assert.equal(f.page.properties.Status.select.name, 'active');
});

test('corrupt autolink path cannot activate a page', async () => {
  const f = fakeNotion({ rendered: windowsFixture.beforeMarkdown });
  await assert.rejects(
    f.client.execute(request(windowsFixture.expectedMarkdown), new AbortController().signal),
    (e) => e.code === 'UNCERTAIN',
  );
  assert.equal(f.mutations().length, 2);
  assert.equal(f.page.properties.Status.select.name, 'updating');
});

test('repaired protected pending page needs explicit publication; same operation only reconciles', async () => {
  const f = fakeNotion({ rendered: windowsFixture.afterMarkdown, failAfter: 'markdown' });
  const store = new Store(':memory:', 'offline-protected-pending');
  const writer = new Writer(store, { invalidate() {}, beginWrite() {}, endWrite() {} }, f.client);
  const r = request(windowsFixture.expectedMarkdown);
  try {
    await assert.rejects(writer.write(r), (e) => e.code === 'UNCERTAIN');
    const mutations = f.mutations().length;
    assert.equal(store.operation(r.operationId).hash, digest(r));
    assert.equal(f.page.properties.Status.select.name, 'updating');
    await assert.rejects(writer.write(r), (e) => e.code === 'UNCERTAIN');
    assert.equal(f.mutations().length, mutations);
    // Simulate the operator's separately reviewed publication of this same page.
    // No production API call or original journal is involved in this unit test.
    f.page.properties.Status.select.name = 'active';
    const result = await writer.write(r);
    assert.equal(result.id, ids.page);
    assert.equal(result.verification.mode, 'notion-v1-literal-path-protection');
    assert.equal(f.mutations().length, mutations);
    assert.equal(f.creates().length, 1);
    assert.equal(store.operation(r.operationId).state, 'complete');
    assert.equal(store.operation(r.operationId).hash, digest(r));
  } finally {
    store.close();
  }
});

const basenameFixture = JSON.parse(
  readFileSync(new URL('./fixtures/technical-basename-roundtrip.json', import.meta.url), 'utf8'),
);

test('synthetic Chinese-adjacent AGENTS.md is protected with no other character changes', () => {
  const prepared = prepareMarkdown(basenameFixture.expectedMarkdown);
  assert.equal(prepared, basenameFixture.expectedMarkdown.replace('AGENTS.md', '`AGENTS.md`'));
  assert.equal(prepareMarkdown(prepared), prepared);
  assert.equal(
    compareMarkdown(basenameFixture.expectedMarkdown, canonicalMarkdown(prepared)).equal,
    true,
  );
  assert.equal(
    compareMarkdown(basenameFixture.expectedMarkdown, basenameFixture.beforeMarkdown).equal,
    false,
  );
  assert.ok(
    compareMarkdown(
      basenameFixture.expectedMarkdown,
      canonicalMarkdown(prepared),
    ).normalization.includes('technical-basename-code-protection'),
  );
});

test('only exact technical basename allowlist is protected', () => {
  assert.equal(
    prepareMarkdown('文件AGENTS.md及README.md、SKILL.md。'),
    '文件`AGENTS.md`及`README.md`、`SKILL.md`。',
  );
  for (const text of [
    'other.md',
    'agents.md',
    'AGENTS.md.bak',
    'myAGENTS.md',
    'prefix-AGENTS.md',
    '/home/example/AGENTS.md',
    'other@AGENTS.md',
  ])
    assert.equal(prepareMarkdown(text), text);
});

test('explicit URL, autolink, labeled link, reference and code text are never rewritten', () => {
  for (const text of [
    'https://AGENTS.md/path?file=README.md',
    'https://example.test/?file=' + literalPath,
    '<https://AGENTS.md>',
    '[用户级AGENTS.md](https://example.test/README.md)',
    '[用户级AGENTS.md][ref]',
    '[用户级AGENTS.md]',
    '`用户级AGENTS.md`',
    '```md\nAGENTS.md\n```',
  ])
    assert.equal(prepareMarkdown(text), text);
});

test('technical basename preservation does not accept added links, altered names or missing H1', () => {
  const protectedBody = prepareMarkdown(basenameFixture.expectedMarkdown);
  for (const actual of [
    protectedBody.replace('`AGENTS.md`', '[AGENTS.md](http://AGENTS.md)'),
    protectedBody.replace('AGENTS.md', 'README.md'),
    protectedBody.replace(/^# [^\n]*\n/, ''),
    protectedBody.replace('refresh_memory', 'refresh\\_memory'),
  ])
    assert.equal(compareMarkdown(basenameFixture.expectedMarkdown, actual).equal, false);
});

test('basename-protected create retains original digest and reports its exact normalization', async () => {
  const r = request(basenameFixture.expectedMarkdown);
  const originalDigest = digest(r);
  const f = fakeNotion({ rendered: canonicalMarkdown(prepareMarkdown(r.input.markdown)) });
  const result = await f.client.execute(r, new AbortController().signal);
  assert.equal(f.mutations()[1].body.replace_content.new_str, prepareMarkdown(r.input.markdown));
  assert.equal(digest(r), originalDigest);
  assert.equal(
    f.creates()[0].body.properties.CreationOperationHash.rich_text[0].text.content,
    originalDigest,
  );
  assert.equal(result.verification.mode, 'notion-v1-technical-literal-protection');
  assert.match(result.verification.warning, /technical file names.*inline code/);
  assert.equal(f.page.properties.Status.select.name, 'active');
});

test('indented-code blank lines, CRLF and final newline remain byte-sensitive', () => {
  for (const [expected, actual] of [
    ['    a\n\n    b', '    a\n    b'],
    ['    a\r\n    b', '    a\n    b'],
    ['\ta\n\n\tb', '\ta\n\tb'],
    ['  \ta\n\n  \tb', '  \ta\n  \tb'],
    ['  \ta\r\n  \tb', '  \ta\n  \tb'],
    ['    a\n', '    a'],
    ['    ```\r\n    a\r\n    ```\r\n', '    ```\n    a\r\n    ```\n'],
  ]) {
    assert.equal(compareMarkdown(expected, actual).equal, false);
    assert.equal(canonicalMarkdown(expected), expected);
  }
});

test('exact indented-code bodies remain accepted with their original bytes', () => {
  for (const value of ['    a\r\n\r\n    b\n', '\ta\n\n\tb'])
    assert.deepEqual(compareMarkdown(value, value), {
      equal: true,
      exact: true,
      normalization: [],
    });
});

test('possible indented code conservatively prevents normalization of the whole page', () => {
  assert.equal(compareMarkdown('P\n\n    a\n\n    b\n\nQ', 'P\n    a\n\n    b\nQ').equal, false);
  assert.equal(compareMarkdown('P\n\nQ', 'P\nQ').equal, true);
});

test('indentation inside fenced code does not disable outside-block normalization', () => {
  for (const delimiter of ['```', '~~~~']) {
    const code = delimiter + '\n    a\r\n\r\n    b\n' + delimiter;
    assert.equal(compareMarkdown('P\n\n' + code + '\n\nQ', 'P\n' + code + '\nQ').equal, true);
    assert.equal(compareMarkdown(code, code.replace('\r\n\r\n', '\r\n')).equal, false);
  }
  const body = '```\n    ```\n\nbody\n```';
  assert.equal(compareMarkdown('P\n\n' + body + '\n\nQ', 'P\n' + body + '\nQ').equal, true);
  assert.equal(compareMarkdown(body, body.replace('\n\nbody', '\nbody')).equal, false);
});

test('mixed space/tab code indentation is never rewritten as inline code', () => {
  for (const indentation of ['\t', ' \t', '  \t', '   \t', '    ']) {
    const code = indentation + literalPath + '\r\n\r\n' + indentation + 'AGENTS.md';
    assert.equal(prepareMarkdown(code), code);
    assert.equal(canonicalMarkdown(code), code);
    assert.equal(compareMarkdown(code, code.replace('\r\n\r\n', '\r\n')).equal, false);
  }
});
