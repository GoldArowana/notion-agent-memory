import { normalizeId, type Block } from '../domain/types.js';

export type IndexBlock = Pick<
  Block,
  'block_id' | 'parent_block_id' | 'position' | 'block_type' | 'plain_text'
>;

interface SiblingFrame {
  blocks: IndexBlock[];
  next: number;
  inherited: string[];
  headings: { level: number; title: string }[];
  path: string[];
}

/** A child's outline inherits its parent's current section. Headings inside that
 * child only affect its own siblings, never later blocks outside its container. */
export function headingPaths(blocks: readonly IndexBlock[]): Map<string, string[]> {
  const byParent = new Map<string | null, IndexBlock[]>();
  const ids = new Set<string>();
  for (const block of blocks) {
    const id = normalizeId(block.block_id);
    if (ids.has(id)) throw new Error('Duplicate block in page outline.');
    ids.add(id);
    const parent = block.parent_block_id === null ? null : normalizeId(block.parent_block_id);
    const group = byParent.get(parent);
    if (group) group.push(block);
    else byParent.set(parent, [block]);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((a, b) => a.position - b.position || a.block_id.localeCompare(b.block_id));
  }

  const paths = new Map<string, string[]>();
  function frame(items: IndexBlock[], inherited: string[]): SiblingFrame {
    return { blocks: items, next: 0, inherited, headings: [], path: inherited };
  }
  const stack = [frame(byParent.get(null) ?? [], [])];
  while (stack.length) {
    const current = stack.at(-1)!;
    const block = current.blocks[current.next++];
    if (!block) {
      stack.pop();
      continue;
    }
    if (/^heading_[1-4]$/.test(block.block_type)) {
      const level = Number(block.block_type.at(-1));
      while (current.headings.length && current.headings.at(-1)!.level >= level) {
        current.headings.pop();
      }
      const title = block.plain_text.trim();
      if (title) current.headings.push({ level, title });
      current.path = [...current.inherited, ...current.headings.map((h) => h.title)];
    }
    const id = normalizeId(block.block_id);
    paths.set(id, current.path);
    const children = byParent.get(id);
    if (children) stack.push(frame(children, current.path));
  }
  if (paths.size !== ids.size) throw new Error('Page outline contains an orphan or cyclic block.');
  return paths;
}
