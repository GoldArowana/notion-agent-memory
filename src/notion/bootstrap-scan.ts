import { canonicalHash, normalizeId } from '../domain/types.js';
import {
  listNotion,
  readNoteBlocks,
  type BootstrapRequest,
  type NotionObject,
} from './bootstrap-api.js';
import { isLegacyMemorySource } from './bootstrap-layout.js';
import { salvageLegacyPage, type SalvagedMemory } from './legacy-salvage.js';
import {
  isReadingSource,
  isReadingDirectory,
  projectionOrigin,
  readingEdition,
} from './bootstrap-reading.js';

export interface LegacyGroup {
  id: string;
  kind: 'database' | 'page';
  archive: boolean;
  complete: boolean;
  projection: boolean;
  fingerprint: string;
  notes: { id: string; edited: string; record: SalvagedMemory }[];
}

const active = (r: NotionObject) => !(r.in_trash || r.archived || r.is_archived);
const kind = (r: NotionObject) =>
  r.type === 'child_page' || r.object === 'page'
    ? 'page'
    : r.type === 'child_database' || r.object === 'database'
      ? 'database'
      : null;

function owned(r: NotionObject, object: string, id: string, parent: string, ownerType: string) {
  if (
    r.object !== object ||
    normalizeId(r.id) !== id ||
    !active(r) ||
    r.parent?.type !== ownerType ||
    normalizeId(r.parent[ownerType]) !== parent
  )
    throw new Error('Unverified resource parent');
}

/** Separate owned notes/collections from their enclosing page's authored block tree.
 * Synced copies, URL links, mentions, and relation properties never become traversal edges. */
function separate(blocks: NotionObject[], children: NotionObject[]): NotionObject[] {
  return blocks.flatMap((block) => {
    if (kind(block)) {
      children.push(block);
      return [];
    }
    return [block.children ? { ...block, children: separate(block.children, children) } : block];
  });
}

export async function scanLegacy(
  request: BootstrapRequest,
  rootId: string,
  children: NotionObject[],
  currentDatabaseIds: ReadonlySet<string>,
  warn: (message: string) => void,
  inventoryOnly = false,
) {
  const root = normalizeId(rootId),
    current = new Set([...currentDatabaseIds].map(normalizeId));
  const groups: LegacyGroup[] = [],
    seen = new Set([root]),
    reading = new Set<string>(),
    canonical = new Map<string, NotionObject>(),
    readable = new Map<string, SalvagedMemory>();
  const projectionRows = new Map<LegacyGroup, NotionObject[]>();
  let skipped = 0,
    incompleteBranches = 0;
  // Identify real, directly-owned databases before recognizing any directories linking to them.
  const entries: NotionObject[] = [];
  for (const block of children) {
    let at = root;
    try {
      if (!active(block)) continue;
      at = normalizeId(block.id);
      if (kind(block)) {
        if (block.parent?.type !== 'page_id' || normalizeId(block.parent.page_id) !== root)
          throw new Error('Cannot verify root inventory ownership');
        entries.push(block);
        continue;
      }
      // Columns and toggles can own pages at the root. A synced copy never owns its target.
      if (
        block.has_children &&
        (block.type !== 'synced_block' || block.synced_block?.synced_from === null)
      ) {
        owned(block, 'block', normalizeId(block.id), root, 'page_id');
        separate(await readNoteBlocks(request, block.id), entries);
      }
    } catch {
      incompleteBranches++;
      warn('Retained root branch ' + at + ' (children or ownership unverified)');
    }
  }
  entries.sort((a, b) => Number(kind(a) !== 'database') - Number(kind(b) !== 'database'));
  for (const entry of entries) {
    const type = kind(entry);
    if (!type || !active(entry)) continue;
    const id = normalizeId(entry.id);
    if (current.has(id) || seen.has(id)) continue;
    const g: LegacyGroup = {
      id,
      kind: type,
      archive:
        type === 'database' &&
        entry.parent?.type === 'page_id' &&
        normalizeId(entry.parent.page_id) === root,
      complete: true,
      projection: false,
      fingerprint: '',
      notes: [],
    };
    groups.push(g);
    const stamps: string[] = [];
    function failure(at: string, reason = 'resource unavailable or ownership unverified') {
      g.complete = false;
      warn('Retained ' + at + ' (' + reason + ')');
    }
    async function visit(
      ref: NotionObject,
      owner: string,
      ownerType: string,
      supplied?: NotionObject,
      sourceRole?: 'canonical' | 'reading' | 'other',
    ) {
      const rid = normalizeId(ref.id),
        resource = kind(ref);
      if (!resource || current.has(rid)) return;
      try {
        if (seen.has(rid)) throw new Error('Repeated owned resource');
        const obj =
          supplied ?? (await request('GET', (resource === 'page' ? 'pages/' : 'databases/') + rid));
        owned(obj, resource, rid, owner, ownerType);
        seen.add(rid);
        const edited = String(obj.last_edited_time ?? '');
        if (resource === 'page' && !Number.isFinite(Date.parse(edited)))
          throw new Error('Missing edit timestamp');
        stamps.push(
          JSON.stringify([resource, rid, owner, edited, canonicalHash(obj.properties ?? {})]),
        );
        if (resource === 'database') {
          if (!Array.isArray(obj.data_sources) || !obj.data_sources.length)
            throw new Error('Missing data sources');
          const dsIds: string[] = obj.data_sources.map((s: NotionObject) => normalizeId(s.id));
          if (new Set(dsIds).size !== dsIds.length) throw new Error('Repeated data source');
          for (const sid of dsIds) {
            try {
              if (reading.has(sid)) {
                g.archive = false;
                continue;
              }
              const ds = await request('GET', 'data_sources/' + sid);
              if (
                ds.object === 'data_source' &&
                normalizeId(ds.id) === sid &&
                ds.parent?.type === 'database_id' &&
                normalizeId(ds.parent.database_id) !== rid
              ) {
                g.archive = false;
                warn('Retained linked database ' + rid);
                continue;
              }
              owned(ds, 'data_source', sid, rid, 'database_id');
              const role = isLegacyMemorySource(ds)
                ? 'canonical'
                : isReadingSource(ds)
                  ? 'reading'
                  : 'other';
              if (role === 'other' || rid !== g.id) g.archive = false;
              if (role === 'reading' && rid === g.id) {
                reading.add(sid);
                g.projection = true;
              }
              stamps.push(JSON.stringify(['source', sid, rid, canonicalHash(ds.properties)]));
              const rows = await listNotion(request, 'data_sources/' + sid + '/query', {});
              if (role === 'reading' && !rows.length) {
                g.archive = false;
                warn('Retained empty reading database ' + rid);
              }
              for (const row of rows)
                if (active(row)) {
                  if (row.object !== 'page') {
                    failure(sid);
                    continue;
                  }
                  try {
                    await visit(row, sid, 'data_source_id', row, role);
                  } catch {
                    failure(sid);
                  }
                }
            } catch {
              failure(sid);
            }
          }
          return;
        }
        if (sourceRole === 'canonical') canonical.set(rid, obj);
        if (sourceRole === 'reading') {
          const refs = projectionRows.get(g) ?? [];
          refs.push(obj);
          projectionRows.set(g, refs);
          return;
        }
        const blocks = await readNoteBlocks(request, rid);
        if (
          rid === g.id &&
          owner === root &&
          (await isReadingDirectory(request, obj, blocks, reading))
        ) {
          g.projection = true;
          g.archive = true;
          stamps.push(JSON.stringify(['reading-directory', canonicalHash(blocks)]));
          return;
        }
        const descendants: NotionObject[] = [];
        const body = separate(blocks, descendants);
        const result = salvageLegacyPage(obj, body);
        // Notion can report the same edit minute for two distinct editions.
        stamps.push(
          JSON.stringify([
            rid,
            result.status,
            canonicalHash(result.status === 'ready' ? result : body),
          ]),
        );
        if (result.status === 'ready') {
          if (!inventoryOnly) g.notes.push({ id: rid, edited, record: result });
          if (sourceRole === 'canonical') readable.set(rid, result);
        } else if (result.status === 'review') failure(rid, 'body needs review');
        else {
          skipped++;
          if (!inventoryOnly) warn('Skipped ' + rid + ' (' + result.reason + ')');
        }
        for (const child of descendants) {
          g.archive = false;
          try {
            await visit(child, normalizeId(child.parent[child.parent.type]), child.parent.type);
          } catch {
            failure(rid);
          }
        }
      } catch {
        failure(rid);
      }
    }
    const owner = entry.parent;
    if (!owner || !['page_id', 'block_id'].includes(owner.type)) failure(id);
    else await visit(entry, normalizeId(owner[owner.type]), owner.type);
    g.fingerprint = canonicalHash(stamps.sort());
  }
  for (const [group, rows] of projectionRows)
    for (const row of rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
      const id = normalizeId(row.id);
      try {
        const origin = projectionOrigin(row);
        if (!origin || !canonical.has(origin)) {
          group.archive = false;
          warn('Retained reading source with unconfirmed ownership mapping ' + id);
        }
        const source = origin ? readable.get(origin) : undefined;
        const blocks = await readNoteBlocks(request, id);
        const verdict =
          source && origin
            ? await readingEdition(request, row, blocks, canonical.get(origin)!, source)
            : 'distinct';
        group.fingerprint = canonicalHash([
          group.fingerprint,
          id,
          blocks,
          source?.markdown ?? null,
          verdict,
        ]);
        if (verdict === 'duplicate') {
          skipped++;
          if (!inventoryOnly) warn('Skipped ' + id + ' (verified reading copy)');
          continue;
        }
        if (verdict === 'unverified') {
          group.archive = false;
          warn('Retained ' + id + ' (reading wrapper could not be verified)');
          continue;
        }
        const note = salvageLegacyPage(row, blocks);
        if (note.status === 'ready') {
          if (!inventoryOnly)
            warn('Rescued ' + id + ' (distinct reading edition or missing original)');
          if (!inventoryOnly)
            group.notes.push({
              id,
              edited: row.last_edited_time,
              record: { ...note, tags: [...new Set([...note.tags, 'legacy-reading'])] },
            });
        } else {
          group.archive = false;
          group.complete = false;
          warn('Retained ' + id + ' (reading edition needs review)');
        }
      } catch {
        group.complete = false;
        warn('Retained ' + id + ' (reading copy unavailable)');
      }
    }
  return { groups, skipped, incompleteBranches };
}
