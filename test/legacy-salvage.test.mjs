import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { salvageLegacyPage } from '../dist/notion/legacy-salvage.js';
import { plainSpans } from '../dist/notion/ast.js';

const prefix = 'notion-memory:raw-markdown:v2;encoding=base64;';
const op = 'ab000000-0000-4000-8000-000000000001',
  request = 'a'.repeat(64);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const span = (text) => ({ type: 'text', text: { content: text }, plain_text: text });
const rich = (text) => ({ type: 'rich_text', rich_text: [span(text)] });
const select = (name) => ({ type: 'select', select: { name } });
const code = (text, caption = '') => ({
  type: 'code',
  code: {
    language: 'plain text',
    caption: caption ? [span(caption)] : [],
    rich_text: [span(text)],
  },
});
const page = (extra) => ({
  object: 'page',
  properties: { Name: { type: 'title', title: [span('Shell configuration')] }, ...extra },
});
const native = (type, text) => ({ type, [type]: { rich_text: [span(text)] } });
function bound(markdown) {
  const p = page({
    SchemaVersion: { type: 'number', number: 2 },
    OperationId: rich(op),
    OperationHash: rich(request),
    Type: select('fact'),
    Scope: rich('windows'),
    Tags: { multi_select: [{ name: 'shell' }, { name: 'legacy-import' }] },
    Tier: select('core'),
  });
  const header = prefix + 'sha256=' + sha(markdown) + ';operation=' + op + ';request=' + request;
  const encoded = Buffer.from(markdown).toString('base64');
  return { p, b: code(encoded, header), header, encoded };
}
test('published v0.3.3 wire layout preserves UTF-8, CRLF, code and local paths and maps source metadata', () => {
  const body =
    '# 工作环境\r\n\r\n保留这个参数。\r\n\r\n~~~powershell\r\nC:\\Example\\Tool.exe\r\n~~~\r\n';
  const { p, b, header, encoded } = bound(body);
  b.code.caption = [span(header.slice(0, 10)), span(header.slice(10))];
  b.code.rich_text = [span(encoded.slice(0, 23)), span(encoded.slice(23))];
  const result = salvageLegacyPage(p, [b]);
  assert.equal(result.status, 'ready');
  assert.equal(result.format, 'raw-markdown-v2');
  assert.equal(result.markdown, body);
  assert.deepEqual(
    result.blocks.map((x) => x.type),
    ['heading_1', 'paragraph', 'code'],
  );
  assert.match(plainSpans(result.blocks[2].rich_text), /C:\\Example\\Tool.exe/);
  assert.deepEqual(
    [result.kind, result.tier, result.scope, result.tags],
    ['fact', 'semantic', 'windows', ['shell', 'legacy-import']],
  );
});
test('raw marker in payload, optional hash, merged Notion spans and verified multi-block fragments', () => {
  const body = '自动化 '.repeat(800) + 'finish';
  const { encoded, header, p } = bound(body);
  for (const [source, blocks] of [
    [page({}), [code(prefix + '\n' + encoded)]],
    [page({}), [code(encoded, prefix)]],
    [p, [code(encoded.slice(0, 1700), header), code(encoded.slice(1700))]],
  ]) {
    const result = salvageLegacyPage(source, blocks);
    assert.equal(result.status, 'ready', result.reason);
    assert.equal(result.markdown, body);
  }
  assert.equal(
    salvageLegacyPage(page({}), [code(prefix + encoded.slice(0, 12)), code(encoded.slice(12))])
      .status,
    'review',
  );
});
test('corrupt encodings are reported; uncertain provenance, mixed blocks, unknown versions and checksum mismatches retain the source', () => {
  for (const invalid of ['', '====', 'YWJ', 'YQ==\n', 'YR==', 'SGVsbG8%%']) {
    assert.equal(salvageLegacyPage(page({}), [code(prefix + invalid)]).status, 'skip', invalid);
  }
  assert.equal(
    salvageLegacyPage(page({}), [code(prefix + '/w==')]).status,
    'review',
    'non-UTF-8 bytes retain their source',
  );
  const { p, b } = bound('real body');
  const altered = structuredClone(b);
  altered.code.rich_text = [span(Buffer.from('other body').toString('base64'))];
  assert.equal(salvageLegacyPage(p, [altered]).status, 'review');
  const foreign = structuredClone(p);
  foreign.properties.OperationHash = rich('b'.repeat(64));
  assert.equal(salvageLegacyPage(foreign, [b]).status, 'review');
  assert.equal(salvageLegacyPage(p, [b, native('paragraph', 'Keep me')]).status, 'review');
  assert.equal(
    salvageLegacyPage(p, [altered], { markdown: 'must never fall back' }).status,
    'review',
  );
  assert.equal(
    salvageLegacyPage(page({}), [code('notion-memory:raw-markdown:v3;encoding=base64;SGk=')])
      .status,
    'review',
  );
  const formatted = structuredClone(b);
  formatted.code.rich_text[0].annotations = { bold: true };
  assert.equal(salvageLegacyPage(p, [formatted]).status, 'review');
});
test('old SchemaVersion metadata can outlive its marker after native editing or a simple export', () => {
  const { p, encoded } = bound('原文内容');
  const edited = salvageLegacyPage(p, [
    native('paragraph', '人工修订的正文'),
    code('echo "ready"'),
  ]);
  assert.equal(edited.format, 'native');
  assert.match(edited.markdown, /人工修订的正文/);
  for (const container of [code(encoded, prefix), code(prefix + '\n' + encoded)]) {
    const simple = salvageLegacyPage(p, [container]);
    assert.equal(simple.markdown, '原文内容');
    assert.deepEqual(simple.tags, ['shell', 'legacy-import']);
  }
  assert.equal(
    salvageLegacyPage(p, [code(encoded)], { markdown: 'do not mask ambiguous code' }).status,
    'review',
  );
  assert.equal(
    salvageLegacyPage(p, [code(encoded.slice(0, 5)), code(encoded.slice(5))]).status,
    'review',
  );
});
test('legacy size limits reject oversize bytes, excessive item counts and oversized decoded text', () => {
  const { p, b } = bound('中'.repeat(50000));
  assert.equal(salvageLegacyPage(p, [b]).status, 'ready');
  assert.equal(
    salvageLegacyPage(page({}), [code(prefix + Buffer.from('a'.repeat(50001)).toString('base64'))])
      .status,
    'review',
  );
  const many = structuredClone(b);
  many.code.rich_text = Array.from({ length: 101 }, () => span('YQ=='));
  assert.equal(salvageLegacyPage(p, [many]).status, 'review');
  assert.equal(salvageLegacyPage(page({}), [code(prefix + 'A'.repeat(200004))]).status, 'review');
});
test('a legacy v1 container retains its original page for manual review', () => {
  const body = 'literal v1 content with LF\n',
    { p } = bound(body);
  const result = salvageLegacyPage(p, [
    code(
      body,
      'notion-memory:raw-markdown:v1;sha256=' +
        sha(body) +
        ';operation=' +
        op +
        ';request=' +
        request,
    ),
  ]);
  assert.equal(result.status, 'review');
});
test('native trees, direct Markdown, checked todos and unknown blocks have explicit outcomes', () => {
  const item = native('to_do', 'run tests');
  item.to_do.checked = true;
  const parent = native('bulleted_list_item', 'Next actions');
  parent.has_children = true;
  parent.children = [item];
  const result = salvageLegacyPage(page({ Tier: select('episodic') }), [
    native('heading_1', 'Notes'),
    parent,
    code('local script'),
  ]);
  assert.equal(result.status, 'ready');
  assert.equal(result.tier, 'episodic');
  assert.equal(result.blocks[1].children[0].checked, true);
  assert.equal(result.blocks[2].language, 'plain text');
  assert.equal(result.format, 'native');
  assert.equal(result.scope, '');
  assert.equal(salvageLegacyPage(page({}), [native('paragraph', '')]).status, 'skip');
  delete parent.children;
  assert.equal(salvageLegacyPage(page({}), [parent]).status, 'review');
  assert.equal(
    salvageLegacyPage(page({}), [{ type: 'future_widget', future_widget: { text: 'important' } }])
      .status,
    'review',
  );
  const direct = salvageLegacyPage(page({}), [], {
    markdown: { markdown: '## Heading\n\nA note.', truncated: false, unknown_block_ids: [] },
  });
  assert.equal(direct.format, 'markdown');
  assert.equal(direct.blocks[0].type, 'heading_2');
  for (const warning of [
    { truncated: true },
    { unknown_block_ids: [op] },
    { warnings: ['not available'] },
  ]) {
    assert.equal(
      salvageLegacyPage(page({}), [], { markdown: { markdown: 'partial', ...warning } }).status,
      'review',
    );
  }
});
test('positive system and fixture identity can be skipped while engineering notes with similar titles remain', () => {
  for (const role of ['test_fixture', 'system_dashboard', 'command_queue'])
    assert.equal(
      salvageLegacyPage(page({ 'Record role': select(role) }), [native('paragraph', 'placeholder')])
        .status,
      'skip',
    );
  const technical = page({
    Name: { title: [span('Integration test dashboard and memory canaries')] },
    Type: select('inference'),
  });
  const result = salvageLegacyPage(technical, [
    native('paragraph', 'Record the AST test protocol and the incident investigation.'),
  ]);
  assert.equal(result.status, 'ready');
  assert.equal(result.kind, 'inference');
  assert.equal(result.tier, 'semantic');
  assert.equal(
    salvageLegacyPage(page({ Status: select('updating') }), [native('paragraph', 'unfinished')])
      .status,
    'review',
  );
});
