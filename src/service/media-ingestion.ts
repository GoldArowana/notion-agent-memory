import { canonicalHash, DefinitiveWriteError, MODALITIES, normalizeId } from '../domain/types.js';
import type { Modality, PageSnapshot, Preconditions } from '../domain/types.js';
import type { AssetMirrorService } from '../assets/mirror-service.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { nodeFromNative } from '../notion/ast.js';
import { replayResult } from './write-receipt.js';

export interface IngestMediaInput extends Preconditions {
  page_id: string;
  local_path?: string;
  url?: string;
  modality: Modality;
  caption?: string;
  after_block_id?: string;
  operation_id?: string;
}

export interface NativeMedia {
  modality: Modality;
  url: string;
  caption?: string;
  filename?: string;
}

type Append = (parentId: string, media: NativeMedia, afterBlockId?: string) => Promise<string>;
type VerifiedPage = { page: PageSnapshot; revision: string | null };
type ReadActivePage = () => Promise<VerifiedPage>;

export interface IngestResult {
  action: 'ingest_media';
  operation_id: string;
  page_id: string;
  data_source_id: string;
  asset_id: string;
  block_id: string | null;
  attached: boolean;
  cache_refreshed: boolean;
  repair_queued?: boolean;
  caption: string;
  modality: Modality;
  filename: string;
  sha256: string;
  byte_size: number;
  mime_type: string;
  persistent_uri: string;
  public_url: string | null;
  deduplicated: boolean;
  message?: string;
}

function parentForInsert(page: PageSnapshot, after?: string): string {
  if (!after) return page.source.page_id;
  const blocks = new Map(page.blocks.map((b) => [b.block_id, b]));
  const anchor = blocks.get(after);
  if (!anchor) throw new DefinitiveWriteError('Insertion anchor is outside the guarded page');
  for (let parent = anchor.parent_block_id; parent !== null;) {
    const block = blocks.get(parent);
    if (
      !block ||
      nodeFromNative(block.block_id, block.block_type, block.rich_metadata).type === 'readonly'
    )
      throw new DefinitiveWriteError('Cannot attach media inside a read-only subtree');
    parent = block.parent_block_id;
  }
  return anchor.parent_block_id ?? page.source.page_id;
}

// A public source may use stable query parameters for object IDs or formatting.
// Never publish temporary signatures or bearer credentials as native Notion URLs.
export function externalEmbedUrl(value: string | undefined): string | null {
  if (!value) return null;
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  for (const key of u.searchParams.keys()) {
    if (
      /^(?:x-amz-|x-goog-|x-oss-|x-cos-|x-ms-)/i.test(key) ||
      /(?:token|secret|credential|signature|password|authorization|api[_-]?key)/i.test(key) ||
      /^(?:auth|sig|s|exp|expires|policy|key-pair-id|key|awsaccesskeyid|googleaccessid|ossaccesskeyid|jwt|hmac|st|se|sp|sv|skoid|hdnts|hdntl)$/i.test(
        key,
      )
    )
      return null;
  }
  u.hash = '';
  return u.href;
}

export async function ingestMedia(
  input: IngestMediaInput,
  store: SqliteStore,
  assets: AssetMirrorService,
  append: Append,
  readActive: ReadActivePage,
  readAfterAppend: (revision: string | null) => Promise<PageSnapshot>,
): Promise<IngestResult> {
  if (!!input.local_path === !!input.url || !MODALITIES.includes(input.modality))
    throw new DefinitiveWriteError('Provide one local_path or URL and a supported modality');
  const pageId = normalizeId(input.page_id);
  const after = input.after_block_id && normalizeId(input.after_block_id);
  const { operation_id, ...fields } = input;
  const requestHash = canonicalHash({
    ...fields,
    action: 'ingest_media',
    page_id: pageId,
    after_block_id: after,
  });
  const prepare = async () => {
    const initial = await readActive();
    parentForInsert(initial.page, after);
    return assets.ingest(input);
  };
  // A file or public source URL may contain new bytes on a later call. Derive
  // implicit receipts from the verified bytes; supplied IDs replay without I/O.
  const prepared = operation_id === undefined ? await prepare() : undefined;
  const digest = Buffer.from(
    canonicalHash([requestHash, prepared?.blob.sha256 ?? null]).slice(0, 32),
    'hex',
  );
  digest[6] = (digest[6]! & 15) | 0x80;
  digest[8] = (digest[8]! & 63) | 0x80;
  const op = normalizeId(operation_id ?? digest.toString('hex'));
  const { fresh, operation } = store.claimOperation(
    op,
    requestHash,
    'update',
    pageId,
    'external_untrusted',
  );
  if (!fresh) {
    const result = replayResult<IngestResult>(operation);
    const owner = store.pageFingerprint(pageId);
    if (!store.isSourceActive(result.data_source_id) || owner?.status === 'archived')
      throw new Error('Page is outside the active data sources');
    if (!owner || owner.data_source_id !== result.data_source_id) {
      const live = await readAfterAppend(store.pageRevision(pageId));
      if (live.source.status !== 'active' || live.source.data_source_id !== result.data_source_id)
        throw new Error('Page has moved or is no longer active');
    }
    return result;
  }

  let dispatched = false;
  let confirmed = false;
  try {
    const stored = prepared ?? (await prepare());
    // Staging, hashing and uploading large media can take minutes. Validate
    // permission, the insertion anchor and supplied page guards again before attachment.
    const { page, revision } = await readActive();
    const parent = parentForInsert(page, after);
    const { blob, persistentUri, filename } = stored;
    const publicUrl = blob.public_or_cdn_url ?? externalEmbedUrl(input.url);
    const result: IngestResult = {
      action: 'ingest_media',
      operation_id: op,
      page_id: pageId,
      data_source_id: page.source.data_source_id,
      asset_id: op,
      block_id: null,
      attached: false,
      cache_refreshed: true,
      caption: input.caption ?? '',
      modality: input.modality,
      filename,
      sha256: blob.sha256,
      byte_size: blob.byte_size,
      mime_type: blob.mime_type,
      persistent_uri: persistentUri,
      public_url: publicUrl,
      deduplicated: stored.deduplicated,
    };
    if (!publicUrl) {
      result.message =
        'Stored in the vault. A public CDN asset URL or stable public HTTPS source is required to attach a Notion block.';
      const persist = () =>
        store.assets.saveLocal(
          {
            asset_id: op,
            page_id: pageId,
            blob,
            persistent_uri: persistentUri,
            filename,
            caption: result.caption,
            modality: input.modality,
          },
          () => store.settleOperation(op, 'completed', result, pageId),
        );
      if (!store.commitSyncRead(pageId, revision, page, undefined, op, persist).applied)
        throw new Error('The target page changed during media ingest. Retry the operation.');
      return result;
    }

    dispatched = true;
    const id = normalizeId(
      await append(
        parent,
        { modality: input.modality, url: publicUrl, caption: result.caption, filename },
        after,
      ),
    );
    confirmed = true;
    result.attached = true;
    result.asset_id = id;
    result.block_id = id;
    try {
      const freshRevision = store.pageRevision(pageId);
      // The previous caller's version precondition applied before append. Refresh
      // directly using the guarded page reader, without reapplying that old version.
      const latest = await readAfterAppend(freshRevision);
      result.cache_refreshed = store.commitSyncRead(
        pageId,
        freshRevision,
        latest,
        {
          block_id: id,
          blob,
          persistent_uri: persistentUri,
          filename,
          original_url: publicUrl,
          modality: input.modality,
        },
        op,
      ).applied;
    } catch {
      result.cache_refreshed = false;
    }
    if (!result.cache_refreshed) {
      try {
        store.jobs.enqueue({ job_type: 'sync_page', target_id: pageId, priority: 80 });
        result.repair_queued = true;
      } catch {
        // Keep the confirmed append replayable even if the repair queue is unavailable.
        result.repair_queued = false;
      }
    }
    store.settleOperation(op, 'completed', result, pageId);
    return result;
  } catch (error) {
    if (confirmed)
      throw new Error('Media was attached; verify the recorded operation before retrying', {
        cause: error,
      });
    if (error instanceof DefinitiveWriteError) {
      store.settleOperation(op, 'failed', { message: error.message });
      throw error;
    }
    if (!dispatched) {
      store.releaseUnsentOperation(op, requestHash);
      throw error;
    }
    throw new Error(
      'Media attachment outcome is uncertain; verify the remote page before retrying. Operation ' +
        op,
      { cause: error },
    );
  }
}
