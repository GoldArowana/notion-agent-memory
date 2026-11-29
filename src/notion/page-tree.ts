import type { Block, MediaAsset, PageSnapshot } from '../domain/types.js';
import { mapBlock, propertiesHash } from './block-mapper.js';
import { companionMediaId } from './companion-marker.js';

class DuplicateBlockError extends Error {}

export async function readPageTree(
  id: string,
  listingHash: string,
  childrenOf: (parentId: string) => AsyncIterable<Record<string, unknown>>,
  previous?: PageSnapshot,
): Promise<{ blocks: Block[]; media: MediaAsset[] }> {
  const blocks: Block[] = [];
  const media: MediaAsset[] = [];
  const byParent = new Map<string | null, Block[]>();
  const oldRows = new Map(previous?.blocks.map((row) => [row.block_id, row]));
  const oldAssets = new Map(previous?.media_assets.map((asset) => [asset.block_id, asset]));
  for (const row of previous?.blocks ?? []) {
    const siblings = byParent.get(row.parent_block_id);
    if (siblings) siblings.push(row);
    else byParent.set(row.parent_block_id, [row]);
  }
  const visited = new Set([id]);
  function record(block: Block, asset?: MediaAsset | null) {
    if (visited.has(block.block_id))
      throw new DuplicateBlockError('Duplicate block in Notion block tree');
    visited.add(block.block_id);
    blocks.push(block);
    if (asset) media.push(asset);
  }
  function reuse(parentId: string) {
    for (const row of byParent.get(parentId) ?? []) {
      record(row, oldAssets.get(row.block_id));
      if (!companionMediaId(row.block_type, row.rich_metadata)) reuse(row.block_id);
    }
  }
  const walk = async (parent: string, top: boolean) => {
    const children = [];
    const old = byParent.get(top ? null : parent) ?? [];
    let changed =
      top &&
      previous !== undefined &&
      (previous.listing_properties_hash ?? propertiesHash(previous.source.raw_properties)) !==
        listingHash;
    for await (const raw of childrenOf(parent)) {
      const index = children.length;
      const { block, asset } = mapBlock(raw, id, top ? null : parent, index);
      const cached = oldRows.get(block.block_id);
      const same =
        !!cached &&
        !!block.last_edited_time &&
        cached.last_edited_time === block.last_edited_time &&
        block.block_type === cached.block_type &&
        propertiesHash(block.rich_metadata) === propertiesHash(cached.rich_metadata);
      const syncedCopy = raw.type === 'synced_block' && block.rich_metadata.synced_from != null;
      const container =
        raw.has_children === true &&
        !['child_page', 'child_database'].includes(block.block_type) &&
        !companionMediaId(block.block_type, block.rich_metadata) &&
        !syncedCopy;
      if (
        !same ||
        old[index]?.block_id !== block.block_id ||
        container !== byParent.has(block.block_id)
      )
        changed = true;
      children.push({ block, asset, container, same });
    }
    if (old.length !== children.length) changed = true;
    for (const { block, asset, container, same } of children) {
      record(block, asset);
      if (container) {
        // A page edit with no visible change here could be a deeper leaf edit. Probe
        // those branches; otherwise reuse unchanged siblings. Targeted/full reads
        // omit the previous snapshot and always traverse every owned child.
        if (changed && same && byParent.has(block.block_id)) reuse(block.block_id);
        else await walk(block.block_id, false);
      }
    }
  };
  try {
    await walk(id, true);
  } catch (error) {
    // A move can leave the old parent's timestamp unchanged while the new
    // parent already exposes the child. Retry once without cached descendants.
    if (previous && error instanceof DuplicateBlockError)
      return readPageTree(id, listingHash, childrenOf);
    throw error;
  }
  return { blocks, media };
}
