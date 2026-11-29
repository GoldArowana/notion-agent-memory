import { createHash } from 'node:crypto';
import type { ActorKind } from '../security/memory-trust.js';

export const KINDS = ['note', 'fact', 'inference', 'resource', 'media'] as const;
export const MODALITIES = ['image', 'audio', 'video', 'pdf', 'file'] as const;
export const TEXT_BLOCK_TYPES = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
  'quote',
] as const;
export type Kind = (typeof KINDS)[number];
export type Modality = (typeof MODALITIES)[number];

export const MEMORY_TIERS = ['core', 'episodic', 'semantic', 'procedural'] as const;
export const EPISTEMIC_STATUSES = [
  'fact',
  'preference',
  'hypothesis',
  'episode',
  'superseded',
  'archived',
] as const;
export type MemoryTier = (typeof MEMORY_TIERS)[number];
export type EpistemicStatus = (typeof EPISTEMIC_STATUSES)[number];

export interface MemoryFields {
  memory_tier?: MemoryTier;
  epistemic_status?: EpistemicStatus;
  importance?: number;
  confidence?: number;
  occurred_at?: string;
  valid_from?: string;
  valid_until?: string | null;
  superseded_by_page_id?: string | null;
}

export interface Source extends MemoryFields {
  page_id: string;
  data_source_id: string;
  title: string;
  kind: Kind;
  scope: string;
  tags: string[];
  source_url: string;
  status: 'active' | 'archived';
  created_time?: string;
  last_edited_time: string;
  content_hash: string;
  synced_at: string;
  raw_properties: Record<string, unknown>;
}
export interface Block {
  block_id: string;
  page_id: string;
  parent_block_id: string | null;
  position: number;
  block_type: string;
  plain_text: string;
  markdown_fragment: string;
  rich_metadata: Record<string, unknown>;
  last_edited_time: string;
}
export interface MediaAsset {
  asset_id: string;
  block_id: string;
  page_id: string;
  modality: Modality;
  hosting_type: 'notion_hosted' | 'external';
  filename?: string | null;
  blob_sha256?: string | null;
  original_url: string;
  url_expires_at: string | null;
  persistent_uri: string | null;
  sha256: string | null;
  transcript_or_ocr: string | null;
  processing_status: 'pending_mirror' | 'mirrored' | 'pending_ai' | 'indexed' | 'failed';
}
export interface PageSnapshot {
  /** Server actor metadata; never reconstructed from user-controlled Notion properties. */
  authorship?: { creator?: ActorKind; editor?: ActorKind; verifiedEdition?: boolean };
  /** Fingerprint of the listing before paginated relation properties are expanded. */
  listing_properties_hash?: string;
  source: Source;
  blocks: Block[];
  media_assets: MediaAsset[];
}
export interface SearchInput {
  query: string;
  mode?: 'hybrid' | 'lexical' | 'semantic';
  data_source_id?: string;
  date_range?: { from?: string; to?: string };
  recency_boost?: boolean;
  rerank?: boolean;
  scope?: string;
  kind?: Kind;
  tags?: string[];
  modality?: Modality;
  limit?: number;
}
export type ContentBlock =
  | { type: (typeof TEXT_BLOCK_TYPES)[number]; text: string }
  | { type: 'code'; text: string; language?: string; caption?: string }
  | { type: Modality; url: string; caption?: string };

export interface PageFields extends MemoryFields {
  title?: string;
  kind?: Kind;
  scope?: string;
  tags?: string[];
  blocks?: ContentBlock[];
  markdown?: string;
}
/** A memory create must override a Notion template's scope, including the default empty scope. */
export interface NativeCreateFields extends PageFields {
  allowMissingEmptyScope?: true;
}
export interface CreateInput extends PageFields {
  dedup_check?: boolean;
  operation_id: string;
  title: string;
}
export interface Preconditions {
  expected_last_edited_time?: string;
  expected_content_hash?: string;
}
export interface UpdateInput extends PageFields, Preconditions {
  page_id: string;
  operation_id: string;
}
export interface AppendBlocksInput extends Preconditions {
  page_id: string;
  target_block_id?: string;
  operation_id: string;
  markdown: string;
}
export interface ArchiveInput extends Preconditions {
  page_id: string;
  operation_id: string;
}
export const NOTION_ID_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function normalizeId(id: string): string {
  if (!NOTION_ID_PATTERN.test(id)) {
    throw new Error('Expected a Notion UUID');
  }
  const hex = id.replaceAll('-', '').toLowerCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** Hash JSON objects independently of property insertion order. Array order is meaningful. */
export function canonicalHash(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
  if (json === undefined) throw new TypeError('Expected a JSON value');
  return createHash('sha256').update(json, 'utf8').digest('hex');
}

/** Safe, caller-correctable errors in a memory request. */
export class MemoryInputError extends Error {}

/** No remote change was applied. */
export class DefinitiveWriteError extends Error {}

/** A guarded page changed before dispatch; the rejected mutation made no remote change. */
export class PageVersionConflictError extends DefinitiveWriteError {}

/** The caller submitted a different request under an existing idempotency key. */
export class OperationConflictError extends DefinitiveWriteError {}

/** The remote service may have applied part or all of a mutation. Reconciliation is required. */
export class UncertainWriteError extends Error {}
