import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { bootstrapFixture, plain, rich } from './bootstrap-fresh-fixture.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const pageParent = (id) => ({ type: 'page_id', page_id: id });
const sourceParent = (id) => ({ type: 'data_source_id', data_source_id: id });
const textProp = (text) => ({ type: 'rich_text', rich_text: rich(text) });
const oldColumns = Object.fromEntries(
  Object.entries({
    Name: 'title',
    Type: 'select',
    Scope: 'rich_text',
    Tags: 'multi_select',
    Source: 'rich_text',
    Status: 'select',
    SchemaVersion: 'number',
    OperationId: 'rich_text',
    OperationHash: 'rich_text',
    CreationOperationId: 'rich_text',
    CreationOperationHash: 'rich_text',
  }).map(([name, type]) => [name, { [type]: {} }]),
);
const titles = ['Memories', 'Media & Sources', 'Entities & Triggers'];
const foreignText = 'This private notebook belongs to a different root and should stay untouched.';
const notes = [
  {
    title: 'Pressure sensor test protocol',
    text: 'Thermoclinebaseline is the stable reference for pump telemetry. Keep the sampling interval at ten seconds for repeatable measurements.',
  },
  {
    title: 'Calibration decision',
    text: 'Retain the violetcalibration procedure. 校准前先保存初始读数，再比较传感器复测结果。',
  },
];
function legacyFixture(f) {
  const old = f.database(f.root.id, 'Memories', { ...oldColumns, 'Record role': { select: {} } });
  const other = f.database(f.outside.id, 'Memories', oldColumns);
  const sibling = f.page(pageParent(f.root.id), 'Human project scratchpad');
  f.append(sibling.id, {
    type: 'paragraph',
    paragraph: {
      rich_text: rich(
        'Scratchpadoptics records a hand-written observation about the secondary mirror.',
      ),
    },
  });
  const baseline = f.page(sourceParent(other.source.id), 'Personal journal');
  f.append(baseline.id, { type: 'paragraph', paragraph: { rich_text: rich(foreignText) } });
  function entry(title, version) {
    const op = randomUUID(),
      hash = sha(op);
    const row = f.page(sourceParent(old.source.id), title, {
      properties: {
        SchemaVersion: { type: 'number', number: version },
        Type: { type: 'select', select: { name: 'fact' } },
        Status: { type: 'select', select: { name: 'active' } },
        Scope: textProp('instruments'),
        Source: textProp('Archived calibration log'),
        Tags: { type: 'multi_select', multi_select: [{ name: 'lab' }] },
        OperationId: textProp(op),
        OperationHash: textProp(hash),
        CreationOperationId: textProp(op),
        CreationOperationHash: textProp(hash),
      },
    });
    return { row, op, hash };
  }
  const a = entry(notes[0].title, 1),
    b = entry(notes[1].title, 2);
  f.append(a.row.id, { type: 'paragraph', paragraph: { rich_text: rich(notes[0].text) } });
  function code({ row, op, hash }, body, encoded) {
    const header =
      'notion-memory:raw-markdown:v2;encoding=base64;sha256=' +
      sha(body) +
      ';operation=' +
      op +
      ';request=' +
      hash;
    return f.append(row.id, {
      type: 'code',
      code: { language: 'plain text', caption: rich(header), rich_text: rich(encoded) },
    });
  }
  code(b, notes[1].text, Buffer.from(notes[1].text).toString('base64'));
  entry('Empty schema fixture', 1);
  const labeled = entry('Operational test scratchpad', 1);
  labeled.row.properties['Record role'] = { type: 'select', select: { name: 'test_fixture' } };
  f.append(labeled.row.id, {
    type: 'paragraph',
    paragraph: { rich_text: rich('scratchedfixture observations.') },
  });
  code(entry('Broken import', 2), 'corruptfixturemarker', '**!bad base64!**');
  return { old, other, sibling, baseline, sourcePages: [a.row, b.row] };
}
const writes = (rows) =>
  rows.filter(
    (r) =>
      r.method === 'PATCH' ||
      r.method === 'DELETE' ||
      (r.method === 'POST' && ['pages', 'databases', 'data_sources'].includes(r.kind) && !r.action),
  );
function successful(result) {
  assert.equal(result.code, 0, result.stdout + '\n' + result.stderr);
}
const named = (f, title) =>
  [...f.databases.values()].filter(
    (db) => !db.in_trash && db.parent.page_id === f.root.id && plain(db.title) === title,
  );
const members = (f, id) =>
  [...f.pages.values()].filter((row) => !row.in_trash && row.parent.data_source_id === id);
const heading = (row) => plain(Object.values(row.properties).find((v) => v.type === 'title').title);
function lookup(f, word) {
  const db = new DatabaseSync(f.cache, { readOnly: true });
  try {
    return db
      .prepare('SELECT DISTINCT page_id FROM chunks_fts WHERE chunks_fts MATCH ?')
      .all(word)
      .map((row) => row.page_id);
  } finally {
    db.close();
  }
}

test('CLI stops before writing when a listed database is actually owned by another root', async (t) => {
  const f = await bootstrapFixture(t);
  const { other } = legacyFixture(f);
  // Model a stale root listing after a user moved a database into a private area.
  f.childrenOf(f.root.id).unshift({
    object: 'block',
    id: other.db.id,
    type: 'child_database',
    has_children: false,
    parent: pageParent(f.root.id),
    child_database: { title: 'Memories' },
  });
  const refused = await f.run(['--apply']);
  assert.notEqual(refused.code, 0);
  assert.ok(
    f.requests.some(
      (req) => req.method === 'GET' && req.kind === 'databases' && req.id === other.db.id,
    ),
    refused.stderr,
  );
  assert.deepEqual(writes(f.requests), []);
  assert.equal(other.db.in_trash, false);
  assert.ok(
    !f.requests.some(
      (req) => req.kind === 'data_sources' && req.id === other.source.id && req.action === 'query',
    ),
  );
});

test(
  'CLI previews safely, recreates three related databases, imports native content, warms FTS and reruns without duplication',
  { timeout: 120000 },
  async (t) => {
    const f = await bootstrapFixture(t);
    const { old, other, sibling, baseline, sourcePages } = legacyFixture(f);
    const preview = await f.run();
    successful(preview);
    assert.deepEqual(writes(f.requests), []);
    assert.equal(old.db.in_trash, false);
    const invalid = await f.run(['--write-env']);
    assert.notEqual(invalid.code, 0);
    assert.deepEqual(writes(f.requests), []);
    let warmedAtArchive;
    f.faults.intercept = (req) => {
      if (req.kind === 'databases' && req.id === old.db.id && req.body.in_trash) {
        warmedAtArchive = lookup(f, 'thermoclinebaseline');
      }
    };
    const applied = await f.run(['--apply', '--write-env']);
    successful(applied);
    const destinations = titles.map((name) => {
      const selected = named(f, name);
      assert.equal(selected.length, 1, 'active collection ' + name);
      return f.sources.get(selected[0].data_sources[0].id);
    });
    const [main, ...side] = destinations;
    assert.notEqual(main.id, old.source.id);
    for (const source of side) {
      const link = source.properties.Memories;
      assert.equal(link.relation.type, 'dual_property');
      assert.equal(link.relation.data_source_id, main.id);
      const inverse = Object.values(main.properties).find(
        (p) => p.id === link.relation.dual_property.synced_property_id,
      );
      assert.equal(inverse.relation.data_source_id, source.id);
    }
    const imported = members(f, main.id);
    assert.equal(imported.length, 3);
    assert.deepEqual(warmedAtArchive, [imported.find((row) => heading(row) === notes[0].title).id]);
    const scratchpad = imported.find((row) => heading(row) === 'Human project scratchpad');
    assert.ok(scratchpad);
    assert.deepEqual(lookup(f, 'scratchpadoptics'), [scratchpad.id]);
    assert.equal(f.pages.get(sibling.id).in_trash, false);
    for (const [i, note] of notes.entries()) {
      const copy = imported.find((p) => heading(p) === note.title);
      assert.ok(copy, note.title);
      assert.ok(
        f
          .childrenOf(copy.id)
          .map((b) => plain(b[b.type].rich_text))
          .join('\n')
          .includes(note.text),
      );
      const searchable = i ? 'violetcalibration' : 'thermoclinebaseline';
      assert.deepEqual(lookup(f, searchable), [copy.id]);
      assert.ok(!lookup(f, searchable).includes(sourcePages[i].id));
    }
    assert.deepEqual(lookup(f, 'corruptfixturemarker'), []);
    assert.deepEqual(lookup(f, 'scratchedfixture'), []);
    assert.equal(old.db.in_trash, true);
    const changes = writes(f.requests);
    const archive = changes.findIndex(
      (r) => r.id === old.db.id && (r.body.in_trash || r.body.archived),
    );
    assert.ok(archive >= 0);
    const beforeArchive = f.requests.slice(0, f.requests.indexOf(changes[archive]));
    for (const copy of imported) {
      assert.ok(
        beforeArchive.some(
          (r) =>
            r.method === 'GET' &&
            r.kind === 'blocks' &&
            r.id === copy.id &&
            r.action === 'children',
        ),
        'read back the destination blocks before archiving',
      );
    }
    assert.equal(
      changes
        .slice(0, archive)
        .filter(
          (r) =>
            r.method === 'POST' && r.kind === 'pages' && r.body.parent.data_source_id === main.id,
        ).length,
      3,
    );
    assert.ok(
      !changes.some((r) => [sibling.id, other.db.id, other.source.id, baseline.id].includes(r.id)),
    );
    assert.ok(!f.requests.some((r) => r.id === other.source.id || r.id === baseline.id));
    const env = await readFile(join(f.dir, '.env'), 'utf8');
    assert.ok(env.includes('NOTION_DATA_SOURCE_ID=' + main.id));
    for (const [i, role] of ['sources', 'entities'].entries())
      assert.ok(env.includes(role + '=' + side[i].id));
    const before = f.requests.length;
    successful(await f.run(['--apply', '--write-env']));
    assert.deepEqual(writes(f.requests.slice(before)), []);
    assert.equal(members(f, main.id).length, 3);
  },
);

test(
  '409 during a legacy note copy leaves its database intact and allows a later run to verify existing copies',
  { timeout: 120000 },
  async (t) => {
    const f = await bootstrapFixture(t);
    const { old } = legacyFixture(f);
    let seen = 0;
    f.faults.intercept = (req) => {
      if (
        req.kind === 'pages' &&
        req.method === 'POST' &&
        !req.id &&
        plain(req.body.properties?.Name?.title) === notes[1].title
      ) {
        seen++;
        return 409;
      }
    };
    const rejected = await f.run(['--apply']);
    assert.ok(seen >= 1, rejected.stderr + '\n' + rejected.stdout);
    assert.notEqual(rejected.code, 0);
    assert.equal(old.db.in_trash, false, 'a failed copy must leave its source available');
    assert.ok(
      !writes(f.requests).some(
        (req) => req.id === old.db.id && (req.body.in_trash || req.body.archived),
      ),
    );
    const primary = named(f, 'Memories').find((db) => db.id !== old.db.id).data_sources[0].id;
    const initial = members(f, primary).map((row) => row.id);
    assert.equal(initial.length, 2, 'other notes remain independently importable');
    f.faults.intercept = null;
    const retry = await f.run(['--apply', '--keep-legacy']);
    successful(retry);
    assert.equal(old.db.in_trash, false);
    const restored = members(f, primary);
    assert.equal(restored.length, 3);
    assert.ok(
      initial.every((id) => restored.some((p) => p.id === id)),
      'retain both previously verified copies',
    );
    assert.deepEqual(
      restored.map(heading).sort(),
      [...notes.map((n) => n.title), 'Human project scratchpad'].sort(),
    );
  },
);

for (const change of [
  'source edited',
  'destination moved',
  'destination trashed',
  'destination edited',
]) {
  test(change + ' after verification prevents archive and environment changes', async (t) => {
    const f = await bootstrapFixture(t);
    const { old, other, sourcePages } = legacyFixture(f);
    let changed = false;
    f.faults.intercept = (req) => {
      // The second source enumeration starts after all copies were verified and the cache warmed.
      if (
        changed ||
        req.kind !== 'data_sources' ||
        req.id !== old.source.id ||
        req.action !== 'query'
      )
        return;
      const primary = named(f, 'Memories').find((db) => db.id !== old.db.id);
      const copies = primary ? members(f, primary.data_sources[0].id) : [];
      if (copies.length !== 3) return;
      const copy = copies.find((p) => heading(p) === notes[0].title);
      assert.deepEqual(lookup(f, 'thermoclinebaseline'), [copy.id]);
      if (change === 'destination moved') copy.parent = sourceParent(other.source.id);
      else if (change === 'destination trashed') copy.in_trash = true;
      else {
        const page = change === 'source edited' ? sourcePages[0] : copy;
        page.last_edited_time = '2026-04-03T10:11:12.000Z';
        f.childrenOf(page.id)[0].paragraph.rich_text = rich(
          'A person added a measurement after verification.',
        );
      }
      changed = true;
    };
    const result = await f.run(['--apply', '--write-env']);
    assert.equal(changed, true, result.stdout + '\n' + result.stderr);
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      change === 'source edited'
        ? /source inventory changed/i
        : /verified destination changed or was removed/i,
    );
    assert.equal(old.db.in_trash, false);
    assert.ok(
      !writes(f.requests).some(
        (req) => req.id === old.db.id && (req.body.in_trash || req.body.archived),
      ),
    );
    await assert.rejects(readFile(join(f.dir, '.env')), { code: 'ENOENT' });
  });
}
