import { DefinitiveWriteError, normalizeId, UncertainWriteError } from '../domain/types.js';
import { nativeBlock, type AstBlock, type Json } from './ast.js';
import type { InsertPosition } from './block-reconciler.js';

const MAX_BODY_BYTES = 500_000;
const MAX_CHILDREN = 100;

export interface InsertTree {
  block: Json;
  descendants: InsertTree[];
  count: number;
  bytes: number;
}

type SendBatch = (parent: string, body: Json) => Promise<Json>;

function serializePosition(position: InsertPosition): Json {
  return typeof position === 'string'
    ? { type: position }
    : { type: 'after_block', after_block: { id: normalizeId(position.after) } };
}

// A newly created table must include at least one native row. Other descendants
// are sent after obtaining their parent's real Notion ID, one level per request.
export function prepareInsertion(nodes: readonly AstBlock[], fresh = false): InsertTree[] {
  function prepare(node: AstBlock, parent?: AstBlock): InsertTree {
    if (fresh && node.id) throw new DefinitiveWriteError('New content cannot reuse a block ID');
    const block = nativeBlock(node);
    if (node.type === 'table') {
      if (
        !node.children.length ||
        node.children.some(
          (row) =>
            row.type !== 'table_row' ||
            row.cells.length !== node.table_width ||
            row.children.length,
        )
      ) {
        throw new DefinitiveWriteError('A table needs rows matching its column count');
      }
    } else if (parent && node.type === 'table_row' && parent.type !== 'table') {
      throw new DefinitiveWriteError('A table row needs a table parent');
    }
    if (
      node.children.length &&
      !(
        [
          'paragraph',
          'quote',
          'toggle',
          'callout',
          'to_do',
          'numbered_list_item',
          'bulleted_list_item',
          'table',
        ].includes(node.type) ||
        ('is_toggleable' in node && node.is_toggleable)
      )
    ) {
      throw new DefinitiveWriteError('This block type cannot contain children: ' + node.type);
    }
    const descendants = node.children.map((child) => prepare(child, node));
    let count = 1;
    if (node.type === 'table') {
      const [first] = descendants.splice(0, 1);
      block.table = { ...(block.table as Json), children: [first!.block] };
      count++;
    }
    const bytes = Buffer.byteLength(JSON.stringify(block));
    // Allow for the largest insertion-position envelope and JSON array separators.
    if (bytes + 128 > MAX_BODY_BYTES)
      throw new DefinitiveWriteError('A single block exceeds the Notion request size limit');
    return { block, descendants, count, bytes };
  }
  try {
    return nodes.map((node) => prepare(node));
  } catch (error) {
    if (error instanceof DefinitiveWriteError) throw error;
    throw new DefinitiveWriteError(error instanceof Error ? error.message : 'Invalid new block', {
      cause: error,
    });
  }
}

export async function appendPrepared(
  parentId: string,
  trees: InsertTree[],
  position: InsertPosition,
  send: SendBatch,
): Promise<string[]> {
  const root = normalizeId(parentId);
  const seen = new Set([root]);
  let wrote = false;
  async function append(parent: string, siblings: InsertTree[], at: InsertPosition) {
    const inserted: string[] = [];
    for (let offset = 0; offset < siblings.length;) {
      const nativePosition = serializePosition(at);
      let bytes = Buffer.byteLength(JSON.stringify({ children: [], position: nativePosition }));
      let count = 0;
      const batch: InsertTree[] = [];
      while (offset < siblings.length) {
        const tree = siblings[offset]!;
        const nextBytes = bytes + tree.bytes + (batch.length ? 1 : 0);
        if (count + tree.count > MAX_CHILDREN || nextBytes > MAX_BODY_BYTES) break;
        batch.push(tree);
        offset++;
        count += tree.count;
        bytes = nextBytes;
      }
      if (!batch.length)
        throw new DefinitiveWriteError('A native block exceeds the Notion append limit');
      const response = await send(parent, {
        children: batch.map((tree) => tree.block),
        position: nativePosition,
      });
      wrote = true;
      if (!Array.isArray(response.results) || response.results.length !== batch.length) {
        throw new Error('Notion did not return the IDs of all inserted siblings');
      }
      const ids = response.results.map((raw: Json) => {
        if (typeof raw?.id !== 'string') throw new Error('Missing inserted block ID');
        const id = normalizeId(raw.id);
        if (seen.has(id)) throw new Error('Notion returned a duplicate inserted block ID');
        seen.add(id);
        return id;
      });
      inserted.push(...ids);
      at = { after: ids.at(-1)! };
      for (const [index, tree] of batch.entries()) {
        if (tree.descendants.length) await append(ids[index]!, tree.descendants, 'end');
      }
    }
    return inserted;
  }

  try {
    return await append(root, trees, position);
  } catch (error) {
    if (wrote)
      throw new UncertainWriteError(
        'Notion accepted part of the inserted tree; verify before retrying',
        { cause: error },
      );
    throw error;
  }
}
