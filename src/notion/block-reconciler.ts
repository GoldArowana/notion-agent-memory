import {
  canonicalHash,
  DefinitiveWriteError,
  normalizeId,
  UncertainWriteError,
} from '../domain/types.js';
import { nativePayload, type AstBlock, type Json } from './ast.js';
import { prepareInsertion } from './block-insertion.js';

export interface ReconcileStats {
  blocksUnchanged: number;
  blocksUpdated: number;
  blocksInserted: number;
  blocksDeleted: number;
}

export type InsertPosition = 'start' | 'end' | { after: string };

export interface BlockWriter {
  patchBlock(id: string, payload: Json): Promise<void>;
  archiveBlock(id: string): Promise<void>;
  appendBlocks(parentId: string, nodes: AstBlock[], position?: InsertPosition): Promise<string[]>;
}

type Mutation =
  | { action: 'patch'; id: string; payload: Json }
  | { action: 'archive'; id: string }
  | { action: 'insert'; parentId: string; nodes: AstBlock[]; position: InsertPosition };

export interface ReconciliationPlan {
  stats: ReconcileStats;
  mutations: Mutation[];
}

function fail(message: string): never {
  throw new DefinitiveWriteError(message);
}

function isProtected(node: AstBlock): boolean {
  return (
    node.type === 'readonly' ||
    (node.type === 'callout' && node.icon?.type === 'file') ||
    ('hosting_type' in node && node.hosting_type === 'notion_hosted')
  );
}

function count(nodes: AstBlock[]): number {
  return nodes.reduce((total, node) => total + 1 + count(node.children), 0);
}

function compatibleKey(node: AstBlock): string {
  if (node.type === 'readonly') return 'readonly:' + node.original_type;
  if (node.type === 'callout' && node.icon?.type === 'file') return 'callout:hosted_icon';
  if (node.type === 'table') return 'table:' + node.table_width;
  if ('hosting_type' in node) return node.type + ':' + node.hosting_type;
  return node.type;
}

// Hunt–Szymanski LCS across a sibling range. For huge duplicate runs, pair occurrences
// by ordinal before taking the increasing subsequence to bound memory and CPU.
function align(old: string[], wanted: string[]): [number, number][] {
  let first = 0;
  while (first < old.length && first < wanted.length && old[first] === wanted[first]) first++;
  let oldEnd = old.length;
  let newEnd = wanted.length;
  while (oldEnd > first && newEnd > first && old[oldEnd - 1] === wanted[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const positions = new Map<string, number[]>();
  for (let i = first; i < oldEnd; i++) {
    const key = old[i]!;
    const group = positions.get(key);
    if (group) group.push(i);
    else positions.set(key, [i]);
  }
  let candidates = 0;
  for (let j = first; j < newEnd; j++) candidates += positions.get(wanted[j]!)?.length ?? 0;
  type Link = { i: number; j: number; previous: Link | undefined };
  const tails: Link[] = [];
  function extend(i: number, j: number) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (tails[middle]!.i < i) low = middle + 1;
      else high = middle;
    }
    if (tails[low]?.i !== i) tails[low] = { i, j, previous: tails[low - 1] };
  }
  const next = new Map<string, number>();
  for (let j = first; j < newEnd; j++) {
    const key = wanted[j]!;
    const matches = positions.get(key);
    if (!matches) continue;
    if (candidates > 200_000) {
      const n = next.get(key) ?? 0;
      if (n < matches.length) extend(matches[n]!, j);
      next.set(key, n + 1);
    } else {
      for (let n = matches.length - 1; n >= 0; n--) extend(matches[n]!, j);
    }
  }
  const chain: [number, number][] = [];
  for (let p = tails.at(-1); p; p = p.previous) chain.push([p.i, p.j]);
  chain.reverse();
  const pairs: [number, number][] = [];
  for (let i = 0; i < first; i++) pairs.push([i, i]);
  for (const pair of chain) pairs.push(pair);
  for (let i = oldEnd, j = newEnd; i < old.length; i++, j++) pairs.push([i, j]);
  return pairs;
}

function anchors(current: AstBlock[], desired: AstBlock[]): Map<AstBlock, AstBlock> {
  const byId = new Map<string, AstBlock>();
  const parent = new Map<AstBlock, AstBlock | undefined>();
  function index(node: AstBlock, owner?: AstBlock) {
    if (!node.id) fail('Missing block ID in remote snapshot');
    const id = normalizeId(node.id);
    if (byId.has(id)) fail('Duplicate remote block ID');
    byId.set(id, node);
    parent.set(node, owner);
    node.children.forEach((child) => index(child, node));
  }
  current.forEach((node) => index(node));

  const bound = new Map<AstBlock, AstBlock>();
  const inverse = new Map<AstBlock, AstBlock>();
  function visit(node: AstBlock): AstBlock | undefined {
    const assetId = 'asset_id' in node ? node.asset_id : undefined;
    if (assetId && node.id && normalizeId(assetId) !== normalizeId(node.id))
      fail('Conflicting asset and block references');
    const ref = node.id ?? assetId;
    let remote = ref ? byId.get(normalizeId(ref)) : undefined;
    if (ref && !remote) fail('Block reference is outside the target tree: ' + ref);
    if (!ref && isProtected(node)) fail('Protected content requires its existing block ID');
    for (const child of node.children) {
      const boundChild = visit(child);
      if (!boundChild) continue;
      const owner = parent.get(boundChild);
      if (!owner || (remote && owner !== remote))
        fail('Existing blocks cannot be moved between parents');
      remote = owner;
    }
    if (remote) {
      if (inverse.has(remote)) fail('Duplicate or conflicting block reference');
      if (compatibleKey(remote) !== compatibleKey(node))
        fail('Existing block reference has a conflicting type or table width');
      bound.set(node, remote);
      inverse.set(remote, node);
    }
    return remote;
  }
  for (const node of desired) {
    const boundRoot = visit(node);
    if (boundRoot && parent.get(boundRoot))
      fail('Existing block cannot be moved to a different parent');
  }
  return bound;
}

function validateStructure(node: AstBlock, parent?: AstBlock): void {
  if (node.type === 'readonly') return;
  if (
    node.type === 'table_row' &&
    (parent?.type !== 'table' || node.cells.length !== parent.table_width)
  )
    fail('A table row must match the width of its parent table');
  if (
    node.type === 'table' &&
    (!node.children.length || node.children.some((child) => child.type !== 'table_row'))
  )
    fail('A table requires at least one row and can only contain table rows');
  if (
    node.children.length &&
    ![
      'table',
      'paragraph',
      'quote',
      'toggle',
      'bulleted_list_item',
      'numbered_list_item',
      'to_do',
      'callout',
    ].includes(node.type) &&
    !('is_toggleable' in node && node.is_toggleable)
  )
    fail('This ' + node.type + ' block cannot contain children');
  node.children.forEach((child) => validateStructure(child, node));
}

/** Planning is pure. All identity and passthrough constraints are checked before a caller can write. */
export function planReconciliation(
  parentId: string,
  current: AstBlock[],
  desired: AstBlock[],
): ReconciliationPlan {
  try {
    return planBlocks(parentId, current, desired);
  } catch (error) {
    if (error instanceof DefinitiveWriteError) throw error;
    throw new DefinitiveWriteError(
      error instanceof Error ? error.message : 'Invalid block reconciliation',
      { cause: error },
    );
  }
}

function planBlocks(
  parentId: string,
  current: AstBlock[],
  desired: AstBlock[],
): ReconciliationPlan {
  const bound = anchors(current, desired);
  desired.forEach((node) => validateStructure(node));
  const stats = { blocksUnchanged: 0, blocksUpdated: 0, blocksInserted: 0, blocksDeleted: 0 };
  const mutations: Mutation[] = [];
  const hashes = new Map<AstBlock, string>();
  function signature(node: AstBlock): string {
    const known = hashes.get(node);
    if (known) return known;
    const value = node.type === 'readonly' ? node.original_type : nativePayload(node, 'update');
    const hash = canonicalHash([compatibleKey(node), value, node.children.map(signature)]);
    hashes.set(node, hash);
    return hash;
  }
  function preserveReadonly(before: AstBlock, after: AstBlock): void {
    if (
      compatibleKey(before) !== compatibleKey(after) ||
      (bound.has(after) && bound.get(after) !== before)
    )
      fail('Cannot move children of a readonly block');
    if (before.type === 'readonly') {
      // The compact marker alone represents the entire opaque subtree, at any depth.
      if (!after.children.length) return;
    } else if (
      canonicalHash(nativePayload(before, 'update')) !==
      canonicalHash(nativePayload(after, 'update'))
    ) {
      fail('Cannot edit children of a readonly block');
    }
    if (before.children.length !== after.children.length)
      fail('Cannot edit children of a readonly block');
    after.children.forEach((child, i) => preserveReadonly(before.children[i]!, child));
  }
  function changed(before: AstBlock, after: AstBlock): void {
    if (before.type === 'readonly') {
      preserveReadonly(before, after);
      stats.blocksUnchanged += 1 + count(before.children);
      return;
    }
    const oldPayload = nativePayload(before, 'update');
    const newPayload = nativePayload(after, 'update');
    const fields = Object.fromEntries(
      Object.entries(newPayload).filter(
        ([k, v]) => !(k in oldPayload) || canonicalHash(v) !== canonicalHash(oldPayload[k]),
      ),
    );
    // The callout update endpoint accepts a new icon but has no null/reset variant.
    if (before.type === 'callout' && after.type === 'callout' && before.icon && !after.icon)
      fail('Notion cannot clear a callout icon in place; retain it or supply a different icon');
    if (
      before.type === 'file' &&
      after.type === 'file' &&
      before.hosting_type === 'external' &&
      before.name &&
      !after.name
    )
      fields.name = '';
    const id = before.id!;
    const collapse =
      'is_toggleable' in before &&
      before.is_toggleable &&
      !('is_toggleable' in after && after.is_toggleable);
    if (collapse) siblings(id, before.children, after.children);
    if (Object.keys(fields).length) {
      const payload = { [before.type]: fields };
      if (Buffer.byteLength(JSON.stringify(payload)) > 500_000)
        fail('Block patch exceeds the Notion request limit');
      mutations.push({ action: 'patch', id, payload });
      stats.blocksUpdated++;
    } else stats.blocksUnchanged++;
    if (!collapse) siblings(id, before.children, after.children);
  }
  function siblings(parent: string, old: AstBlock[], wanted: AstBlock[]) {
    const indexes = new Map(old.map((n, i) => [n, i]));
    const matches = new Map<number, number>();
    // Bind explicit references first. Then maximize content matches, and finally align
    // same-type edits only inside the gaps, never across a retained identity.
    function gap(os: number, oe: number, ns: number, ne: number) {
      const left = old.slice(os, oe),
        right = wanted.slice(ns, ne);
      const exact = align(left.map(signature), right.map(signature));
      let i = 0,
        j = 0;
      for (const [a, b] of [...exact, [left.length, right.length] as [number, number]]) {
        for (const [x, y] of align(
          left.slice(i, a).map(compatibleKey),
          right.slice(j, b).map(compatibleKey),
        )) {
          matches.set(ns + j + y, os + i + x);
        }
        if (a < left.length) matches.set(ns + b, os + a);
        i = a + 1;
        j = b + 1;
      }
    }
    let oi = 0,
      ni = 0;
    for (const [j, node] of wanted.entries()) {
      const key = bound.get(node);
      if (!key) continue;
      const i = indexes.get(key);
      if (i === undefined || i < oi) fail('Cannot reorder or move existing block references');
      gap(oi, i, ni, j);
      matches.set(j, i);
      oi = i + 1;
      ni = j + 1;
    }
    gap(oi, old.length, ni, wanted.length);
    const kept = new Set(matches.values());
    function assertDeletable(node: AstBlock) {
      if (isProtected(node))
        fail('Replacement would remove protected content; retain its block marker: ' + node.id);
      node.children.forEach(assertDeletable);
    }
    for (const [i, node] of old.entries()) if (!kept.has(i)) assertDeletable(node);
    let position: InsertPosition = old.length ? 'start' : 'end';
    let additions: AstBlock[] = [];
    function flush() {
      if (!additions.length) return;
      prepareInsertion(additions, true);
      mutations.push({ action: 'insert', parentId: parent, nodes: additions, position });
      stats.blocksInserted += count(additions);
      additions = [];
    }
    for (const [j, node] of wanted.entries()) {
      const i = matches.get(j);
      if (i === undefined) additions.push(node);
      else {
        flush();
        const before = old[i]!;
        changed(before, node);
        position = { after: before.id! };
      }
    }
    flush();
    for (const [i, node] of old.entries()) {
      if (!kept.has(i)) {
        mutations.push({ action: 'archive', id: node.id! });
        stats.blocksDeleted += 1 + count(node.children);
      }
    }
  }
  siblings(parentId, current, desired);
  return { stats, mutations };
}

export async function applyReconciliation(
  plan: ReconciliationPlan,
  writer: BlockWriter,
): Promise<ReconcileStats> {
  let applied = 0;
  try {
    for (const mutation of plan.mutations) {
      switch (mutation.action) {
        case 'patch':
          await writer.patchBlock(mutation.id, mutation.payload);
          break;
        case 'archive':
          await writer.archiveBlock(mutation.id);
          break;
        case 'insert':
          await writer.appendBlocks(mutation.parentId, mutation.nodes, mutation.position);
          break;
      }
      applied++;
    }
  } catch (error) {
    if (applied)
      throw new UncertainWriteError('Only part of the block reconciliation was applied', {
        cause: error,
      });
    throw error;
  }
  return plan.stats;
}
