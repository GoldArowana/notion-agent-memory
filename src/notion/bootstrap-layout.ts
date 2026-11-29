import {
  DefinitiveWriteError,
  EPISTEMIC_STATUSES,
  KINDS,
  MEMORY_TIERS,
  normalizeId,
} from '../domain/types.js';
import { listNotion, type BootstrapRequest, type NotionObject } from './bootstrap-api.js';
import { validateSchema } from './block-mapper.js';

const titles = { primary: 'Memories', media: 'Media & Sources', entities: 'Entities & Triggers' };
type Role = keyof typeof titles;
const roles = Object.keys(titles) as Role[];
const prefix = 'notion-agent-memory:v2:';
export interface LayoutSource {
  databaseId: string;
  dataSourceId: string;
}
type Layout<T> = Record<Role, T>;
interface Candidate extends LayoutSource {
  role: Role;
  marked: boolean;
  properties: NotionObject;
}

const select = (names: readonly string[]) => ({
  select: { options: names.map((name) => ({ name })) },
});
const primaryColumns = {
  Name: { title: {} },
  Tier: select(MEMORY_TIERS),
  Status: select(EPISTEMIC_STATUSES),
  Importance: { number: { format: 'number' } },
  Scope: { rich_text: {} },
  Tags: { multi_select: {} },
  Source: { url: {} },
  Kind: select(KINDS),
};
const legacyTypes = {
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

/** The v0.3.x writer's schema includes both its creation and last-write receipts. */
export function isLegacyMemorySource(source: NotionObject): boolean {
  return Object.entries(legacyTypes).every(
    ([name, type]) => source.properties?.[name]?.type === type,
  );
}

function plain(runs: NotionObject[] = []) {
  return runs.map((r) => r.plain_text ?? r.text?.content ?? '').join('');
}
function live(item: NotionObject) {
  return !item.in_trash && !item.archived && !item.is_archived;
}

async function readChild(
  request: BootstrapRequest,
  kind: 'database' | 'data_source',
  id: string,
  parent: string,
) {
  const row = await request('GET', kind + 's/' + id);
  const owner = kind === 'database' ? 'page_id' : 'database_id';
  if (
    row.object !== kind ||
    !live(row) ||
    normalizeId(row.id) !== id ||
    row.parent?.type !== owner ||
    normalizeId(row.parent[owner]) !== parent
  )
    throw new Error('Cannot verify ' + kind + ' as an active direct child of its parent');
  return row;
}

async function readDatabase(request: BootstrapRequest, root: string, databaseId: string) {
  const db = await readChild(request, 'database', databaseId, root);
  const role = roles.find((r) => titles[r] === plain(db.title));
  const markers = plain(db.description)
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(prefix));
  if (markers.length && (!role || markers.length !== 1 || markers[0] !== prefix + role))
    throw new Error('Conflicting V2 database title and layout marker');
  if (!role) return null;
  if (db.data_sources?.length !== 1)
    throw new Error('Cannot choose one data source for ' + titles[role]);
  const dataSourceId = normalizeId(db.data_sources[0].id);
  const ds = await readChild(request, 'data_source', dataSourceId, databaseId);
  if (role === 'primary' && !markers.length && isLegacyMemorySource(ds)) return null;
  const properties = ds.properties as NotionObject;
  const schema = validateSchema(ds);
  if (schema.title !== 'Name') throw new Error('Incompatible Name property on ' + titles[role]);
  if (
    role === 'primary' &&
    !(
      schema.scope &&
      schema.tags &&
      schema.memory?.memory_tier?.name === 'Tier' &&
      schema.memory.epistemic_status?.name === 'Status' &&
      schema.memory.importance &&
      properties.Source?.type === 'url'
    )
  )
    throw new Error('Unrecognized Memories schema at the requested root');
  return { role, marked: !!markers.length, databaseId, dataSourceId, properties };
}

function linksTo(from: Candidate, to: Candidate | null) {
  return Object.values(from.properties).filter(
    (p) =>
      p.type === 'relation' &&
      p.relation?.type === 'dual_property' &&
      typeof p.relation.data_source_id === 'string' &&
      normalizeId(p.relation.data_source_id) === to?.dataSourceId,
  );
}

function checkRelation(extra: Candidate, primary: Candidate | null) {
  const links = linksTo(extra, primary);
  if (!primary || links.length !== 1)
    throw new Error('Cannot verify V2 relation on ' + titles[extra.role]);
  const link = links[0]!,
    inverse = link.relation.dual_property?.synced_property_id;
  const back = linksTo(primary, extra).find((p) => p.id === inverse);
  if (
    typeof inverse !== 'string' ||
    typeof link.id !== 'string' ||
    back?.relation.dual_property?.synced_property_id !== link.id
  )
    throw new Error('Both sides of the ' + titles[extra.role] + ' relation must be visible');
}

async function inspect(request: BootstrapRequest, root: string, children: NotionObject[]) {
  const found: Layout<Candidate | null> = { primary: null, media: null, entities: null };
  const ids = children
    .filter((b) => live(b) && (b.type === 'child_database' || b.object === 'database'))
    .map((b) => normalizeId(b.id));
  for (const id of new Set(ids)) {
    const c = await readDatabase(request, root, id);
    if (!c) continue;
    if (found[c.role]) throw new Error('Multiple databases match ' + titles[c.role]);
    found[c.role] = c;
  }
  for (const c of [found.media, found.entities]) if (c) checkRelation(c, found.primary);
  return found;
}

async function create(
  request: BootstrapRequest,
  root: string,
  role: Role,
  primary: Candidate | null,
) {
  const rich = (value: string) => [{ type: 'text', text: { content: value } }];
  const relation = {
    data_source_id: primary?.dataSourceId,
    type: 'dual_property',
    dual_property: {},
  };
  const properties =
    role === 'primary' ? primaryColumns : { Name: { title: {} }, Memories: { relation } };
  let created: Candidate | null;
  try {
    const db = await request('POST', 'databases', {
      parent: { type: 'page_id', page_id: root },
      title: rich(titles[role]),
      description: rich(prefix + role),
      initial_data_source: { properties },
    });
    created = await readDatabase(request, root, normalizeId(db.id));
  } catch (error) {
    if (error instanceof DefinitiveWriteError) throw error;
    // A lost receipt may follow a committed creation. Reconcile through a fresh
    // root inventory; never submit the same POST again within this run.
    created = (
      await inspect(request, root, await listNotion(request, 'blocks/' + root + '/children'))
    )[role];
    if (!created) throw error;
  }
  if (created?.role !== role || !created.marked)
    throw new Error('Could not verify created ' + titles[role]);
  return created;
}

export function ensureLayout<A extends boolean>(
  request: BootstrapRequest,
  rootId: string,
  children: NotionObject[],
  apply: A,
): Promise<Layout<A extends true ? LayoutSource : LayoutSource | null>>;
export async function ensureLayout(
  request: BootstrapRequest,
  rootId: string,
  children: NotionObject[],
  apply: boolean,
) {
  const root = normalizeId(rootId);
  const found = await inspect(request, root, children);
  let changed = false;
  if (apply)
    for (const role of roles) {
      let c = found[role];
      if (!c) {
        c = found[role] = await create(request, root, role, found.primary);
        changed = true;
      }
      // Kind is the only additional native column required by current create tools.
      if (role === 'primary' && !validateSchema({ properties: c.properties }).kind) {
        try {
          await request('PATCH', 'data_sources/' + c.dataSourceId, {
            properties: { Kind: primaryColumns.Kind },
          });
        } catch (error) {
          if (error instanceof DefinitiveWriteError) throw error;
        }
        const readback = await readDatabase(request, root, c.databaseId);
        if (!readback || !validateSchema({ properties: readback.properties }).kind)
          throw new Error('The necessary Kind column has not been confirmed');
      }
    }
  if (changed) {
    const hub = await readDatabase(request, root, found.primary!.databaseId);
    for (const c of [found.media!, found.entities!]) checkRelation(c, hub);
  }
  function ids(c: Candidate | null) {
    return c && { databaseId: c.databaseId, dataSourceId: c.dataSourceId };
  }
  return { primary: ids(found.primary), media: ids(found.media), entities: ids(found.entities) };
}
