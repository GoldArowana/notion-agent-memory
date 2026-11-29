import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ensureLayout, isLegacyMemorySource } from '../dist/notion/bootstrap-layout.js';

const primaryTypes = {
  Name: 'title',
  Tier: 'select',
  Status: 'select',
  Importance: 'number',
  Scope: 'rich_text',
  Tags: 'multi_select',
  Source: 'url',
};
const v1Types = {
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
};
const definitions = (types) =>
  Object.fromEntries(Object.entries(types).map(([k, type]) => [k, { [type]: {} }]));
function fixture() {
  const root = randomUUID(),
    databases = new Map(),
    sources = new Map(),
    children = [],
    mutations = [];
  const faults = { afterCreate: '', beforeCreate: '' };
  function properties(source, columns) {
    for (const [name, definition] of Object.entries(columns)) {
      const type = Object.keys(definition)[0],
        id = type === 'title' ? 'title' : randomUUID();
      source.properties[name] = { id, type, [type]: definition[type] };
      if (type === 'relation') {
        const rel = definition.relation;
        assert.deepEqual(Object.keys(rel).sort(), ['data_source_id', 'dual_property', 'type']);
        assert.deepEqual(rel.dual_property, {});
        const primary = sources.get(rel.data_source_id);
        assert.ok(primary);
        const reverse = randomUUID();
        source.properties[name].relation = {
          ...rel,
          dual_property: { synced_property_id: reverse },
        };
        primary.properties[source.id] = {
          id: reverse,
          type,
          relation: {
            type: 'dual_property',
            data_source_id: source.id,
            dual_property: { synced_property_id: id },
          },
        };
      }
    }
  }
  function add(title, columns, marker = '') {
    const db = {
      object: 'database',
      id: randomUUID(),
      title: [{ plain_text: title }],
      description: marker ? [{ plain_text: marker }] : [],
      parent: { type: 'page_id', page_id: root },
    };
    const source = {
      object: 'data_source',
      id: randomUUID(),
      parent: { type: 'database_id', database_id: db.id },
      properties: {},
    };
    db.data_sources = [{ id: source.id }];
    sources.set(source.id, source);
    databases.set(db.id, db);
    properties(source, columns);
    children.push({ id: db.id, type: 'child_database', child_database: { title } });
    return { db, source };
  }
  async function request(method, path, body) {
    const [kind, id] = path.split('/');
    if (method === 'GET' && kind === 'blocks')
      return {
        object: 'list',
        results: structuredClone(children),
        has_more: false,
        next_cursor: null,
      };
    if (method === 'GET')
      return structuredClone((kind === 'databases' ? databases : sources).get(id));
    mutations.push({ method, path, body });
    if (method === 'POST') {
      assert.equal(path, 'databases');
      assert.equal(body.parent.page_id, root);
      const name = body.title[0].text.content;
      if (faults.beforeCreate === name) throw new Error('Connection lost before confirmation');
      const { db } = add(
        name,
        body.initial_data_source.properties,
        body.description[0].text.content,
      );
      if (faults.afterCreate === name) throw new Error('Lost database receipt');
      return { object: 'database', id: db.id };
    }
    assert.equal(kind, 'data_sources');
    properties(sources.get(id), body.properties);
    return {};
  }
  return {
    root,
    mutations,
    faults,
    add,
    sources,
    databases,
    children,
    run: (apply) => ensureLayout(request, root, structuredClone(children), apply),
  };
}

test('bootstrap distinguishes the v0 writer and unrelated databases from V2, creates native two-way relations and is idempotent', async () => {
  const f = fixture();
  const old = f.add('Memories', definitions(v1Types));
  assert.ok(isLegacyMemorySource(old.source));
  assert.deepEqual(await f.run(false), { primary: null, media: null, entities: null });
  assert.equal(f.mutations.length, 0);
  const layout = await f.run(true);
  assert.equal(f.mutations.length, 3);
  assert.notEqual(layout.primary.dataSourceId, old.source.id);
  assert.deepEqual(
    new Set(Object.keys(f.mutations[0].body.initial_data_source.properties)),
    new Set([...Object.keys(primaryTypes), 'Kind']),
  );
  for (const slot of ['media', 'entities']) {
    const link = f.sources.get(layout[slot].dataSourceId).properties.Memories;
    assert.equal(link.relation.data_source_id, layout.primary.dataSourceId);
    assert.ok(
      Object.values(f.sources.get(layout.primary.dataSourceId).properties).some(
        (p) => p.id === link.relation.dual_property.synced_property_id,
      ),
    );
  }
  assert.deepEqual(await f.run(false), layout);
  assert.deepEqual(await f.run(true), layout);
  assert.equal(f.mutations.length, 3);
});

test('reuses a compatible unmarked V2 hub and adds only the missing kind column', async () => {
  const f = fixture(),
    original = f.add('Memories', definitions(primaryTypes));
  const writesBefore = structuredClone(original.source.properties);
  const preview = await f.run(false);
  assert.equal(preview.primary.dataSourceId, original.source.id);
  assert.equal(f.mutations.length, 0);
  const result = await f.run(true);
  assert.equal(result.primary.dataSourceId, original.source.id);
  assert.deepEqual(Object.keys(f.mutations[0].body.properties), ['Kind']);
  for (const [name, column] of Object.entries(writesBefore))
    assert.deepEqual(original.source.properties[name], column);
  for (const db of f.databases.values()) db.description = [];
  assert.deepEqual(await f.run(true), result);
  assert.equal(f.mutations.length, 3);
});

test('unknown same-name databases, wrong-root bindings, ambiguous schemas and missing inverse links stop before further writes', async () => {
  const unrelated = fixture();
  unrelated.add('Entities & Triggers', { Name: { title: {} } });
  await assert.rejects(unrelated.run(true), /V2 relation/);
  assert.equal(unrelated.mutations.length, 0);
  const foreign = fixture();
  foreign.add('Memories', definitions(primaryTypes)).db.parent.page_id = randomUUID();
  await assert.rejects(foreign.run(true), /direct child/);
  assert.equal(foreign.mutations.length, 0);
  const ambiguous = fixture();
  ambiguous.add('Memories', definitions(primaryTypes));
  ambiguous.add('Memories', definitions(primaryTypes));
  await assert.rejects(ambiguous.run(true), /Multiple/);
  assert.equal(ambiguous.mutations.length, 0);
  const broken = fixture(),
    layout = await broken.run(true);
  const props = broken.sources.get(layout.primary.dataSourceId).properties;
  delete props[layout.media.dataSourceId];
  await assert.rejects(broken.run(true), /Both sides/);
  assert.equal(broken.mutations.length, 3);
});

test('lost create responses reconcile by reading the root; unconfirmed operations do not submit another POST', async () => {
  const visible = fixture();
  visible.faults.afterCreate = 'Media & Sources';
  const layout = await visible.run(true);
  assert.ok(layout.media.dataSourceId);
  assert.equal(visible.mutations.length, 3);
  const unresolved = fixture();
  unresolved.faults.beforeCreate = 'Media & Sources';
  await assert.rejects(unresolved.run(true), /lost before confirmation/);
  assert.equal(unresolved.mutations.length, 2);
  assert.ok((await unresolved.run(false)).primary);
  assert.equal(unresolved.mutations.length, 2);
  unresolved.faults.beforeCreate = '';
  assert.ok((await unresolved.run(true)).entities);
  assert.equal(unresolved.databases.size, 3);
});
