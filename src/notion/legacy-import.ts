import { canonicalHash, normalizeId } from '../domain/types.js';
import { nativeBlock, nodeFromNative, type AstBlock, type Json } from './ast.js';
import { appendPrepared, prepareInsertion } from './block-insertion.js';
import { mapPage, validateSchema, toNotionProperties } from './block-mapper.js';
import {
  listNotion,
  readNoteBlocks,
  type BootstrapRequest,
  type NotionObject,
} from './bootstrap-api.js';
import type { SalvagedMemory } from './legacy-salvage.js';

type Append = { parent: string; nodes: AstBlock[] };

function pending(
  parent: string,
  nodes: AstBlock[],
  rows: NotionObject[],
  writes: Append[] = [],
): Append[] {
  if (rows.length > nodes.length)
    throw new Error('Extra destination content; manual review needed');
  rows.forEach((row, i) => {
    const wanted = nodes[i]!,
      found = nodeFromNative(undefined, row.type, row[row.type]);
    if (canonicalHash(nativeBlock(found)) !== canonicalHash(nativeBlock(wanted)))
      throw new Error('Destination content differs from the legacy source; manual review needed');
    pending(row.id, wanted.children, row.children ?? [], writes);
  });
  if (rows.length < nodes.length) writes.push({ parent, nodes: nodes.slice(rows.length) });
  return writes;
}

/** Inline small notes in one create. Larger trees use the runtime's byte/count-aware native appender. */
function inlineBody(nodes: AstBlock[], base: Json) {
  let count = 0;
  function encode(node: AstBlock, depth: number): Json {
    if (++count > 100 || depth > 2) {
      count = 101;
      return {};
    }
    const block = nativeBlock(node);
    if (node.children.length)
      block[node.type] = {
        ...(block[node.type] as Json),
        children: node.children.map((n) => encode(n, depth + 1)),
      };
    return block;
  }
  const children = nodes.map((n) => encode(n, 1));
  return count <= 100 && Buffer.byteLength(JSON.stringify({ ...base, children })) <= 500_000
    ? children
    : undefined;
}

/** Serial operator migration. Only the caller archives source pages following successful verification. */
export async function importLegacyPage(
  request: BootstrapRequest,
  targetSourceId: string,
  sourcePageId: string,
  record: SalvagedMemory,
) {
  const destination = normalizeId(targetSourceId),
    source = normalizeId(sourcePageId),
    url = 'https://www.notion.so/' + source.replaceAll('-', '');
  if (
    record.status !== 'ready' ||
    !record.title.trim() ||
    !record.blocks.length ||
    !['semantic', 'episodic'].includes(record.tier) ||
    !record.tags.includes('legacy-import')
  )
    throw new Error('Legacy record is incomplete or has an unsafe tier');
  prepareInsertion(record.blocks); // Reject unrepresentable notes before creating a destination.
  const definition = await request('GET', 'data_sources/' + destination);
  const schema = validateSchema(definition);
  if (!schema.memory?.memory_tier || definition.properties?.Source?.type !== 'url')
    throw new Error('Destination lacks Tier or Source URL');
  const { title, scope, kind, tags, tier } = record;
  const properties = {
    ...toNotionProperties({ title, scope, kind, tags, memory_tier: tier }, schema),
    Source: { url },
  };
  const base = { parent: { type: 'data_source_id', data_source_id: destination }, properties };
  const lookup = async () => {
    const matches = await listNotion(request, 'data_sources/' + destination + '/query', {
      filter: { property: 'Source', url: { equals: url } },
    });
    if (matches.length > 1)
      throw new Error('Multiple destination pages claim the same legacy source');
    return matches.length ? normalizeId(matches[0]!.id) : null;
  };
  let id = await lookup(),
    status: 'created' | 'reused' = 'reused',
    sentComplete = false;
  if (!id) {
    const children = inlineBody(record.blocks, base);
    sentComplete = children !== undefined;
    try {
      id = normalizeId((await request('POST', 'pages', { ...base, children: children ?? [] })).id);
      status = 'created';
    } catch (error) {
      id = await lookup();
      if (!id)
        throw new Error(
          'Create outcome is unconfirmed; inspect the source marker before retrying',
          { cause: error },
        );
    }
  }
  const pageId = id;
  if (pageId === source) throw new Error('Legacy source cannot be its own destination');
  const edition = async () => {
    const page = await request('GET', 'pages/' + pageId),
      s = mapPage(page, destination, schema, [], []).source;
    if (
      page.object !== 'page' ||
      s.page_id !== pageId ||
      s.status !== 'active' ||
      page.parent?.type !== 'data_source_id' ||
      normalizeId(page.parent.data_source_id) !== destination ||
      page.properties?.Source?.url !== url ||
      s.title !== title ||
      s.scope !== scope ||
      s.kind !== kind ||
      s.memory_tier !== tier ||
      canonicalHash(s.tags.sort()) !== canonicalHash([...tags].sort()) ||
      !s.last_edited_time
    )
      throw new Error('Destination metadata differs from the legacy source; manual review needed');
    return s.last_edited_time;
  };
  const remaining = async () =>
    pending(pageId, record.blocks, await readNoteBlocks(request, pageId));
  let version = await edition();
  const writes = await remaining();
  if (writes.length) {
    if (sentComplete) throw new Error('Inline creation not fully visible; inspect before retrying');
    if ((await edition()) !== version) throw new Error('Destination changed before import resumed');
    let failure: unknown;
    try {
      for (const { parent, nodes } of writes)
        await appendPrepared(parent, prepareInsertion(nodes), 'end', (p, b) =>
          request('PATCH', 'blocks/' + p + '/children', b),
        );
    } catch (error) {
      failure = error;
    }
    version = await edition();
    if ((await remaining()).length)
      throw new Error('Append outcome is unconfirmed; inspect the source marker before retrying', {
        cause: failure,
      });
  }
  if ((await edition()) !== version)
    throw new Error('Destination changed during import verification');
  return { status, pageId, lastEdited: version };
}
