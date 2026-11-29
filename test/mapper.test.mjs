import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mapBlock,
  mapPage,
  contentBlockToAst,
  toNotionProperties,
  validateSchema,
} from '../dist/notion/block-mapper.js';
import { nativeBlock } from '../dist/notion/ast.js';
import { clearedMemoryProperties } from '../dist/notion/memory-properties.js';
import { parseMarkdown } from '../dist/notion/markdown-codec.js';

const toNotionBlock = (input) => nativeBlock(contentBlockToAst(input));

const database = '971eb3bb-edb9-47b4-80c6-a5f954c3bbcf';
const page = '3d6aa413-8f13-48cd-9559-d42a507d86d4';
const block = '96d047cf-143b-4cd6-ab77-05889e3de38a';
const when = '2026-10-28T17:08:00.000Z';
const rich = (content, attrs = {}) => ({
  type: 'text',
  text: { content },
  plain_text: content,
  ...attrs,
});
const rawBlock = (type, data) => ({ id: block, type, [type]: data, last_edited_time: when });
const definition = {
  properties: {
    研究标题: { type: 'title' },
    KIND: { type: 'select' },
    Scope: { type: 'rich_text' },
    Tags: { type: 'multi_select' },
  },
};
const schema = validateSchema(definition);
const rawPage = {
  id: page,
  last_edited_time: when,
  properties: {
    研究标题: { type: 'title', title: [rich('研究')] },
    KIND: { type: 'select', select: { name: 'inference' } },
    Scope: { type: 'rich_text', rich_text: [rich('biology')] },
    Tags: { type: 'multi_select', multi_select: [{ name: '论文' }] },
  },
};

test('discovers the native title by type, permits a title-only source and detects incompatible fields', () => {
  const minimal = validateSchema({ properties: { Tags: { type: 'title' } } });
  assert.deepEqual(minimal, { title: 'Tags' });
  assert.deepEqual(toNotionProperties({ title: 'my title' }, minimal), {
    Tags: { title: [{ type: 'text', text: { content: 'my title' } }] },
  });
  assert.throws(() => toNotionProperties({ tags: ['a'] }, minimal), /Add a tags property/);
  assert.throws(() => validateSchema({ properties: { Name: { type: 'rich_text' } } }), /title/);
  assert.throws(
    () => validateSchema({ properties: { Title: { type: 'title' }, Kind: { type: 'number' } } }),
    /select/,
  );
  assert.throws(
    () =>
      validateSchema({
        properties: { N: { type: 'title' }, Kind: { type: 'select' }, kind: { type: 'select' } },
      }),
    /Ambiguous/,
  );
});

test('maps native page metadata and writes only the supplied fields, including an explicit clear', () => {
  const result = mapPage(rawPage, database, schema, [], [], when);
  const info = result.source;
  assert.equal(info.title, '研究');
  assert.equal(info.kind, 'inference');
  assert.equal(info.scope, 'biology');
  assert.deepEqual(info.tags, ['论文']);
  assert.equal(info.last_edited_time, when);
  assert.deepEqual(info.raw_properties, rawPage.properties);
  assert.deepEqual(toNotionProperties({ tags: [], scope: '', kind: 'fact' }, schema), {
    Tags: { multi_select: [] },
    Scope: { rich_text: [] },
    KIND: { select: { name: 'fact' } },
  });
  const selectScope = validateSchema({
    properties: { Name: { type: 'title' }, Scope: { type: 'select' } },
  });
  assert.deepEqual(toNotionProperties({ scope: '' }, selectScope), { Scope: { select: null } });
  assert.equal(
    mapPage({ ...rawPage, in_trash: true }, database, schema, [], []).source.status,
    'archived',
  );
});

test('native memory columns round trip with timestamps and a single replacement relation', () => {
  const cognitive = validateSchema({
    properties: {
      Name: { type: 'title' },
      Type: { type: 'select' },
      Status: { type: 'status', status: { options: [{ name: 'Fact' }, { name: 'Superseded' }] } },
      Importance: { type: 'number' },
      Confidence: { type: 'number' },
      'Occurred At': { type: 'date' },
      'Valid From': { type: 'date' },
      'Valid Until': { type: 'date' },
      'Superseded By': { type: 'relation' },
    },
  });
  const fields = {
    memory_tier: 'procedural',
    epistemic_status: 'superseded',
    importance: 0,
    confidence: 1,
    occurred_at: '2026-11-24',
    valid_from: '2026-10-29T01:08:00+08:00',
    valid_until: when,
    superseded_by_page_id: block,
  };
  const native = toNotionProperties(fields, cognitive);
  assert.deepEqual(native, {
    Type: { select: { name: 'procedural' } },
    Status: { status: { name: 'Superseded' } },
    Importance: { number: 0 },
    Confidence: { number: 1 },
    'Occurred At': { date: { start: '2026-11-24T00:00:00.000Z' } },
    'Valid From': { date: { start: when } },
    'Valid Until': { date: { start: when } },
    'Superseded By': { relation: [{ id: block }] },
  });
  const properties = Object.fromEntries(
    Object.entries(native).map(([name, entry]) => [
      name,
      { type: Object.keys(entry)[0], ...entry },
    ]),
  );
  const snapshot = mapPage(
    { ...rawPage, created_time: when, properties },
    database,
    cognitive,
    [],
    [],
  );
  assert.equal(snapshot.source.status, 'active');
  assert.equal(snapshot.source.created_time, when);
  assert.deepEqual(
    Object.fromEntries(Object.keys(fields).map((key) => [key, snapshot.source[key]])),
    { ...fields, occurred_at: '2026-11-24T00:00:00.000Z', valid_from: when },
  );
  assert.deepEqual(snapshot.source.raw_properties, properties);
  assert.deepEqual(toNotionProperties(fields, cognitive, properties), {});
  assert.deepEqual(
    toNotionProperties(
      { superseded_by_page_id: block.replaceAll('-', '').toUpperCase() },
      cognitive,
      properties,
    ),
    {},
  );
  assert.deepEqual(
    toNotionProperties({ valid_until: null, superseded_by_page_id: null }, cognitive, properties),
    { 'Valid Until': { date: null }, 'Superseded By': { relation: [] } },
  );
  assert.throws(() => toNotionProperties({ epistemic_status: 'preference' }, cognitive), /option/);
  assert.throws(() => toNotionProperties({ importance: NaN }, cognitive), /importance/);
  assert.throws(() => toNotionProperties({ occurred_at: '2026-02-30' }, cognitive), /ISO/);
});

test('only an explicit human clear of the same native column resets a previous memory value', () => {
  const before = {
    Tier: { id: 't', type: 'select', select: { name: 'Core' } },
    Status: { id: 's', type: 'select', select: { name: 'Hypothesis' } },
    'Valid From': { id: 'start', type: 'date', date: { start: '2026-11-24' } },
    'Occurred At': { id: 'at', type: 'date', date: { start: '2026-11-25' } },
  };
  const after = {
    Type: { id: 't', type: 'select', select: null },
    Status: { id: 's', type: 'select', select: null },
    'Valid From': { id: 'start', type: 'date', date: null },
    'Occurred At': { id: 'another-column', type: 'date', date: null },
  };
  assert.deepEqual(clearedMemoryProperties(before, after), [
    'memory_tier',
    'epistemic_status',
    'valid_from',
  ]);
  assert.deepEqual(clearedMemoryProperties(after, after), []);
  assert.deepEqual(clearedMemoryProperties(before, {}), []);
  assert.deepEqual(
    clearedMemoryProperties({ Type: { id: 't', type: 'select', select: { name: 'Book' } } }, after),
    [],
  );
});

test('a colliding Type, Status or incompatible property leaves a legacy source intact', () => {
  const legacy = validateSchema({
    properties: {
      Name: { type: 'title' },
      Type: { type: 'select', select: { options: [{ name: 'Paper' }, { name: 'Book' }] } },
      Status: {
        type: 'status',
        status: { options: [{ name: 'To do' }, { name: 'Done' }, { name: 'Archived' }] },
      },
      Importance: { type: 'formula' },
      Confidence: { type: 'rich_text' },
      'Valid From': { type: 'created_time' },
    },
  });
  assert.deepEqual(legacy, { title: 'Name' });
  assert.deepEqual(
    toNotionProperties(
      { memory_tier: 'episodic', epistemic_status: 'episode', importance: 0.8 },
      legacy,
    ),
    {},
  );
  const both = validateSchema({
    properties: {
      Name: { type: 'title' },
      Type: { type: 'select' },
      Tier: { type: 'select' },
      'Epistemic Status': { type: 'select' },
      Status: { type: 'status' },
    },
  });
  assert.deepEqual(toNotionProperties({ memory_tier: 'core', epistemic_status: 'fact' }, both), {
    Tier: { select: { name: 'core' } },
    'Epistemic Status': { select: { name: 'fact' } },
  });
});

test('memory creates override template scopes and permit only an empty scope on a title-only notebook', () => {
  const plain = validateSchema({ properties: { Name: { type: 'title' } } });
  const scoped = validateSchema({
    properties: { Name: { type: 'title' }, Scope: { type: 'select' } },
  });
  const intent = { scope: '', allowMissingEmptyScope: true };
  assert.deepEqual(toNotionProperties(intent, plain), {});
  assert.deepEqual(toNotionProperties(intent, scoped), { Scope: { select: null } });
  assert.throws(() => toNotionProperties({ ...intent, scope: 'other-team' }, plain), /Add a scope/);
  assert.throws(
    () => toNotionProperties({ scope: '', memory_tier: 'episodic' }, plain),
    /Add a scope/,
  );
});

test('native text, list, quote and code writes stay human readable across UTF-16 boundaries', () => {
  const text = 'a'.repeat(1999) + '🙃'.repeat(2);
  const code = toNotionBlock({ type: 'code', text, language: 'javascript', caption: 'demo' });
  assert.equal(code.code.language, 'javascript');
  assert.equal(code.code.rich_text.length, 2);
  assert.deepEqual(
    code.code.rich_text.map((run) => run.text.content),
    ['a'.repeat(1999), '🙃🙃'],
  );
  assert.equal(
    mapBlock(rawBlock('code', code.code), page, null, 0).block.plain_text,
    text + '\ndemo',
  );
  for (const type of [
    'paragraph',
    'heading_1',
    'heading_2',
    'heading_3',
    'bulleted_list_item',
    'numbered_list_item',
    'quote',
  ]) {
    const entry = toNotionBlock({ type, text: '真实 text' });
    assert.equal(entry[type].rich_text[0].text.content, '真实 text');
    assert.equal(entry.object, 'block');
  }
  assert.throws(() => toNotionBlock({ type: 'quote', text: 'a'.repeat(200001) }), /100|limit/);
});

test('media blocks preserve captions, hosted URL expiries and external links for all modalities', () => {
  for (const type of ['image', 'audio', 'video', 'pdf', 'file']) {
    const entry = toNotionBlock({ type, url: 'https://example.org/media', caption: '讲座' });
    const { block: mapped, asset } = mapBlock(
      { ...entry, id: block },
      page.toUpperCase().replaceAll('-', ''),
      page,
      3,
    );
    assert.equal(mapped.parent_block_id, page);
    assert.equal(mapped.page_id, page);
    assert.equal(mapped.position, 3);
    assert.equal(mapped.plain_text, type === 'file' ? '讲座\nmedia' : '讲座');
    assert.match(mapped.markdown_fragment, /讲座.*example.org/);
    assert.equal(asset.modality, type);
    assert.equal(asset.hosting_type, 'external');
    assert.equal(asset.url_expires_at, null);
    assert.equal(asset.block_id, mapped.block_id);
    assert.equal(asset.processing_status, 'pending_mirror');
    assert.equal(asset.filename, 'media');
  }
  const signed = {
    type: 'file',
    file: { url: 'https://example.org/file?sig=1', expiry_time: when },
    caption: [],
  };
  const { asset } = mapBlock(rawBlock('audio', signed), page, null, 0);
  assert.equal(asset.original_url, signed.file.url);
  assert.equal(asset.url_expires_at, when);
  assert.equal(asset.hosting_type, 'notion_hosted');
  assert.equal(asset.filename, 'file');
  const named = {
    ...signed,
    file: { ...signed.file, url: 'https://example.org/media/%E8%AE%B2%E5%BA%A7.wav?token=abc' },
  };
  assert.equal(mapBlock(rawBlock('audio', named), page, null, 0).asset.filename, '讲座.wav');
  assert.throws(() => toNotionBlock({ type: 'image', url: 'file:///x' }), /HTTP/);
});

test('renders rich styles, links, mentions, tables and fenced code while preserving future block payloads', () => {
  const runs = [
    rich('Link', { href: 'https://example.org/a(b)', annotations: { bold: true } }),
    { type: 'mention', mention: { type: 'page', page: { id: page } }, plain_text: ' @Jane' },
    { type: 'equation', equation: { expression: 'x+y' } },
  ];
  const heading = mapBlock(rawBlock('heading_2', { rich_text: runs }), page, null, 0).block;
  assert.equal(heading.plain_text, 'Link @Janex+y');
  const [decoded] = parseMarkdown(heading.markdown_fragment);
  assert.equal(decoded.type, 'heading_2');
  assert.equal(decoded.rich_text[0].href, 'https://example.org/a(b)');
  assert.equal(decoded.rich_text[0].annotations.bold, true);
  assert.equal(decoded.rich_text[1].mention.pageId, page);
  assert.equal(decoded.rich_text[2].expression, 'x+y');
  const row = mapBlock(
    rawBlock('table_row', { cells: [[rich('a|b')], [rich('内容')]] }),
    page,
    block,
    1,
  ).block;
  assert.equal(row.plain_text, 'a|b | 内容');
  assert.equal(row.markdown_fragment, '| a\\|b | 内容 |');
  const code = mapBlock(
    rawBlock('code', { language: 'javascript', rich_text: [rich('``` hi')] }),
    page,
    null,
    2,
  ).block;
  assert.equal(code.markdown_fragment, '````javascript\n``` hi\n````');
  const metadata = { important: { unknown: true } };
  const unknown = mapBlock(rawBlock('future_type', metadata), page, null, 3).block;
  assert.deepEqual(unknown.rich_metadata, metadata);
  const [marker] = parseMarkdown(unknown.markdown_fragment);
  assert.equal(marker.type, 'readonly');
  assert.equal(marker.original_type, 'future_type');
  assert.equal(marker.id, block);
});

test('an unsupported table mention remains searchable and retains its native row for read-only editing', () => {
  const mention = {
    type: 'mention',
    plain_text: '@Reviewer',
    mention: { type: 'user', user: { id: page } },
  };
  const payload = { cells: [[mention], [rich('signed off')]] };
  const { block: stored } = mapBlock(rawBlock('table_row', payload), page, null, 0);
  assert.equal(stored.plain_text, '@Reviewer | signed off');
  assert.deepEqual(stored.rich_metadata, payload);
  assert.equal(parseMarkdown(stored.markdown_fragment)[0].id, block);
});

test('content hashes ignore rotating hosted download credentials and bookkeeping but detect actual content changes', () => {
  const hash = (data, pageData = rawPage, position = 0) => {
    const { block: item, asset } = mapBlock(rawBlock('image', data), page, null, position);
    return mapPage(pageData, database, schema, [item], [asset]).source.content_hash;
  };
  const source = {
    type: 'file',
    file: { url: 'https://files.example/a?sig=1', expiry_time: when },
    caption: [rich('hello')],
  };
  const renewed = {
    caption: source.caption,
    type: 'file',
    file: { expiry_time: '2099-01-01T00:00:00Z', url: 'https://files.example/a?sig=2' },
  };
  const changedClock = {
    ...rawPage,
    last_edited_time: '2099-01-01T00:00:00Z',
    properties: {
      ...rawPage.properties,
      Edited: { type: 'last_edited_time', last_edited_time: '2099-01-01T00:00:00Z' },
    },
  };
  assert.equal(hash(source), hash(renewed, changedClock));
  assert.notEqual(
    hash(source),
    hash({ ...source, file: { url: 'https://files.example/b?sig=1' } }),
  );
  assert.notEqual(
    hash(source),
    hash({ ...source, caption: [rich('hello', { annotations: { bold: true } })] }),
  );
  assert.notEqual(hash(source), hash(source, rawPage, 1));
  const outside = (url) => ({ type: 'external', external: { url }, caption: [] });
  assert.notEqual(
    hash(outside('https://example.org/?id=1')),
    hash(outside('https://example.org/?id=2')),
  );
});
