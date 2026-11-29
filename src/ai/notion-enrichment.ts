import { randomUUID } from 'node:crypto';
import {
  canonicalHash,
  DefinitiveWriteError,
  normalizeId,
  type MediaAsset,
} from '../domain/types.js';
import type { NotionApiClient } from '../notion/api-client.js';
import { nativePayload, nodeFromNative, type AstBlock } from '../notion/ast.js';
import { assetLocationIdentity } from '../notion/block-mapper.js';
import { companionLink, companionMediaId } from '../notion/companion-marker.js';
import type { CompanionJournal } from '../storage/companion-journal.js';
import type { Extraction } from './provider.js';
import { formatTimestamp, temporalWindows } from './segments.js';

type Writer = Pick<
  NotionApiClient,
  'getPage' | 'getBlock' | 'listChildren' | 'appendBlocks' | 'patchBlock' | 'archiveBlock'
>;
type SectionType = 'callout' | 'bulleted_list_item' | 'paragraph';
interface Section {
  slot: string;
  node: AstBlock;
  digest: string;
}
type Asset = Pick<
  MediaAsset,
  'page_id' | 'block_id' | 'modality' | 'hosting_type' | 'original_url'
>;
const summaryTitle = '🤖 AI Media Index · Summary & Timestamps';

function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  let end = limit - 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end) + '…';
}

function sections(id: string, extraction: Extraction): Section[] {
  const output: Section[] = [];
  const link = companionLink(id);
  function add(slot: string, type: SectionType, label: string, body: string) {
    const digest = canonicalHash([type, label, body]);
    const node: AstBlock = {
      type,
      rich_text: [
        { type: 'text', text: label, href: link + '&part=' + slot + '&digest=' + digest },
        { type: 'text', text: body },
      ],
      children: [],
      ...(type === 'callout' ? { icon: { type: 'emoji', emoji: '💡' } } : {}),
    };
    output.push({ slot, node, digest });
  }
  if (extraction.summary) add('summary', 'callout', 'TL;DR\n', clip(extraction.summary, 1600));
  if (extraction.modality === 'image' && extraction.full_text)
    add('ocr', 'paragraph', 'OCR\n', clip(extraction.full_text, 6000));
  const parts =
    extraction.modality === 'pdf'
      ? extraction.structured_segments.filter((s) => 'page_number' in s)
      : temporalWindows(extraction.structured_segments.filter((s) => 'start_ms' in s));
  // A companion is a readable outline. The full record remains accessible through the transcript tool.
  for (const [i, s] of parts.slice(0, 80).entries()) {
    const page = 'page_number' in s;
    const label = page ? 'Page ' + s.page_number + '\n' : '[' + formatTimestamp(s.start_ms) + '] ';
    const speaker = 'speaker' in s && s.speaker ? s.speaker + ' — ' : '';
    const text = [s.text, s.visual_note].filter(Boolean).join('\n');
    add(
      page ? 'page-' + s.page_number : 'chapter-' + i,
      'bulleted_list_item',
      label,
      clip(speaker + text, 900),
    );
  }
  if (parts.length > 80)
    add(
      'more',
      'paragraph',
      'Full index\n',
      'Additional entries are available in the indexed transcript.',
    );
  if (extraction.extracted_tags.length)
    add('tags', 'paragraph', 'Tags\n', clip(extraction.extracted_tags.join(', '), 800));
  return output;
}

function ownedSection(raw: Record<string, unknown>, mediaId: string) {
  if (typeof raw.id !== 'string' || typeof raw.type !== 'string')
    throw new Error('Invalid Notion companion child');
  const node = nodeFromNative(raw.id, raw.type, raw[raw.type]);
  if (!('rich_text' in node)) return null;
  const [head, ...rest] = node.rich_text;
  const prefix = companionLink(mediaId) + '&part=';
  if (head?.type !== 'text' || !head.href?.startsWith(prefix)) return null;
  const match = /^([a-z0-9-]+)&digest=([a-f0-9]{64})$/.exec(head.href.slice(prefix.length));
  if (!match) return null;
  const digest = match[2]!;
  const clean =
    !head.annotations &&
    !('color' in node && node.color) &&
    (node.type !== 'callout' || (node.icon?.type === 'emoji' && node.icon.emoji === '💡')) &&
    rest.every((s) => s.type === 'text' && !s.annotations && !s.href) &&
    canonicalHash([
      node.type,
      head.text,
      rest.map((s) => (s.type === 'text' ? s.text : '')).join(''),
    ]) === digest;
  return {
    slot: match[1]!,
    digest,
    id: normalizeId(raw.id),
    clean,
    hasChildren: raw.has_children === true,
  };
}

/** Enrich only the selected media and the marked portions of its companion. */
export async function enrichNotionCompanion(
  journal: CompanionJournal,
  api: Writer,
  asset: Asset,
  extraction: Extraction,
  stillCurrent: () => boolean,
): Promise<boolean> {
  const mediaId = normalizeId(asset.block_id),
    pageId = normalizeId(asset.page_id),
    owner = randomUUID();
  const temporal = (modality: string) => modality === 'audio' || modality === 'video';
  if (
    extraction.modality !== asset.modality &&
    !(temporal(extraction.modality) && temporal(asset.modality))
  )
    throw new Error('Companion modality no longer matches its asset');
  if (!journal.lock(mediaId, owner))
    throw new Error('Another worker is enriching this media block');
  function guard() {
    if (!stillCurrent() || !journal.lock(mediaId, owner))
      throw new Error('Media changed during companion enrichment');
  }
  let changed = false;
  async function append(
    parent: string,
    slots: string[],
    nodes: AstBlock[],
    after?: string,
    journalParent = parent,
  ) {
    guard();
    journal.begin(journalParent, slots);
    let ids: string[];
    try {
      ids = await api.appendBlocks(parent, nodes, after ? { after } : 'start');
    } catch (error) {
      // Only a definite pre-dispatch/rejection may clear the pending append.
      if (error instanceof DefinitiveWriteError)
        for (const slot of slots) journal.forget(journalParent, slot, null);
      throw error;
    }
    ids.forEach((id, i) => journal.observe(journalParent, slots[i]!, id));
    changed = true;
    return ids;
  }
  try {
    guard();
    const page = await api.getPage(pageId);
    const media = page.media_assets.find((a) => a.block_id === mediaId);
    const anchor = page.blocks.find((b) => b.block_id === mediaId);
    if (
      page.source.status !== 'active' ||
      page.source.page_id !== pageId ||
      !anchor ||
      !media ||
      asset.modality !== media.modality ||
      asset.hosting_type !== media.hosting_type ||
      assetLocationIdentity(asset.hosting_type, asset.original_url) !==
        assetLocationIdentity(media.hosting_type, media.original_url)
    )
      throw new Error('Media moved, was replaced, or is inaccessible. Sync before enriching it.');
    const parent = anchor.parent_block_id ?? pageId;
    const toggles = page.blocks.filter(
      (b) => companionMediaId(b.block_type, b.rich_metadata) === mediaId,
    );
    if (
      toggles.length > 1 ||
      (toggles.length &&
        ((toggles[0]!.parent_block_id ?? pageId) !== parent ||
          toggles[0]!.position !== anchor.position + 1))
    )
      throw new Error('Conflicting or moved Notion companion markers. Verify the existing toggle.');
    let toggleId = toggles[0]?.block_id;
    if (toggleId) journal.observe(mediaId, 'root', toggleId);
    else {
      const root: AstBlock = {
        type: 'toggle',
        children: [],
        rich_text: [{ type: 'text', text: summaryTitle, href: companionLink(mediaId) }],
      };
      // Scope root creation to the media ID: moving the media to another parent
      // cannot justify repeating an earlier append whose result is not visible.
      [toggleId] = await append(parent, ['root'], [root], mediaId, mediaId);
    }
    if (!toggleId) throw new Error('Missing Notion companion block ID');
    const existing = new Map<string, NonNullable<ReturnType<typeof ownedSection>>>();
    for await (const raw of api.listChildren(toggleId)) {
      const row = ownedSection(raw, mediaId);
      if (!row) continue;
      if (existing.has(row.slot))
        throw new Error('Duplicate marked sections in the Notion companion');
      existing.set(row.slot, row);
      journal.observe(toggleId, row.slot, row.id);
    }
    const wanted = sections(mediaId, extraction);
    const kept = new Set(wanted.map((s) => s.slot));
    async function verifyChild(
      row: NonNullable<ReturnType<typeof ownedSection>>,
      deleting = false,
    ) {
      const raw = await api.getBlock(row.id);
      const live = ownedSection(raw, mediaId);
      const parent = raw.parent as { type?: string; block_id?: string } | undefined;
      if (
        !live?.clean ||
        live.id !== row.id ||
        live.slot !== row.slot ||
        live.digest !== row.digest ||
        raw.in_trash === true ||
        raw.archived === true ||
        raw.is_archived === true ||
        parent?.type !== 'block_id' ||
        typeof parent.block_id !== 'string' ||
        normalizeId(parent.block_id) !== toggleId ||
        (deleting && live.hasChildren)
      )
        throw new Error('Companion section changed or moved before writeback.');
      guard();
    }
    // Preserve edits to generated content and freely added human-authored blocks.
    // Resolve any conflict before changing another part of the same companion.
    for (const row of existing.values())
      if (!row.clean || (!kept.has(row.slot) && row.hasChildren))
        throw new Error('A generated companion section was edited. Review it before refreshing.');
    for (let i = 0, previous: string | undefined; i < wanted.length;) {
      const next = wanted[i]!,
        row = existing.get(next.slot);
      if (row) {
        if (row.digest !== next.digest) {
          await verifyChild(row);
          await api.patchBlock(row.id, { [next.node.type]: nativePayload(next.node, 'update') });
          changed = true;
        }
        previous = row.id;
        i++;
      } else {
        const start = i++;
        while (i < wanted.length && !existing.has(wanted[i]!.slot)) i++;
        const run = wanted.slice(start, i);
        const ids = await append(
          toggleId,
          run.map((s) => s.slot),
          run.map((s) => s.node),
          previous,
        );
        previous = ids.at(-1);
      }
    }
    for (const row of existing.values()) {
      if (kept.has(row.slot)) continue;
      await verifyChild(row, true);
      await api.archiveBlock(row.id);
      journal.forget(toggleId, row.slot, row.id);
      changed = true;
    }
    return changed;
  } finally {
    journal.unlock(mediaId, owner);
  }
}
