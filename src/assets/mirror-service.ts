import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeId, type Modality } from '../domain/types.js';
import type { AssetBlob, StoredAsset } from '../storage/asset-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { runWithLease, type ClaimedJob } from '../storage/sync-jobs.js';
import { DownloadHttpError } from './safe-download.js';
import {
  AssetInputError,
  stageLocal,
  stageRemote,
  type StagedAsset,
  type StageOptions,
} from './staging.js';
import type { AssetVault } from './vault.js';

interface MirrorOptions {
  store: SqliteStore;
  vault: AssetVault;
  refreshBlock(
    asset: StoredAsset,
  ): Promise<{ original_url: string; url_expires_at: string | null }>;
  stageOptions: StageOptions;
  mirrorExternal?: boolean;
  now?: () => number;
}

function counters() {
  return {
    assetsMirrored: 0,
    deduplicatedHits: 0,
    refreshedExpiredUrls: 0,
    bytesTransferred: 0,
    failed: 0,
  };
}
export type MirrorTelemetry = ReturnType<typeof counters>;
type Published = { blob: AssetBlob; persistentUri: string; deduplicated: boolean };

class MirrorFailure extends Error {
  constructor(
    message: string,
    readonly telemetry: MirrorTelemetry,
  ) {
    super(message);
  }
}

export class AssetMirrorService {
  constructor(private readonly options: MirrorOptions) {}

  private checkVault() {
    this.options.store.assets.bindVault(this.options.vault.identity);
  }

  accessUri(blob: AssetBlob): string {
    this.checkVault();
    if (blob.storage_backend !== this.options.vault.backend)
      throw new Error('Asset belongs to a different vault backend.');
    return this.options.vault.accessUrl(blob.storage_key);
  }

  private published(blob: AssetBlob, deduplicated: boolean): Published {
    const { vault } = this.options;
    if (blob.storage_backend !== vault.backend)
      throw new Error('Asset belongs to a different vault backend.');
    const currentUrl = vault.publicUrl(blob.storage_key);
    if (blob.public_or_cdn_url !== currentUrl)
      blob = this.options.store.assets.putBlob({ ...blob, public_or_cdn_url: currentUrl });
    return { blob, deduplicated, persistentUri: vault.persistentUri(blob.storage_key) };
  }

  /** Coordinate the expensive physical write across MCP and worker processes sharing a cache. */
  async publish(staged: StagedAsset): Promise<Published> {
    const assets = this.options.store.assets;
    this.checkVault();
    const { sha256 } = staged;
    const token = randomUUID();
    let waitMs = 50;
    for (;;) {
      const existing = assets.getBlob(sha256);
      if (existing) return this.published(existing, true);
      if (assets.claimBlob(sha256, token, Date.now())) break;
      await delay(waitMs, undefined, { signal: this.options.stageOptions.signal });
      waitMs = Math.min(1000, 2 * waitMs);
    }
    let lost = false;
    const renew = () => {
      try {
        if (!assets.renewBlob(sha256, token, Date.now())) lost = true;
      } catch {
        lost = true;
      }
    };
    const heartbeat = setInterval(renew, 20_000);
    try {
      const existing = assets.getBlob(sha256);
      if (existing) return this.published(existing, true);
      const physical = await this.options.vault.publish(staged);
      renew();
      if (lost) throw new Error('Asset publication lease expired.');
      const blob = assets.putBlob({
        sha256,
        byte_size: staged.byteSize,
        mime_type: staged.mimeType,
        storage_backend: physical.storageBackend,
        storage_key: physical.storageKey,
        public_or_cdn_url: physical.publicUrl,
      });
      return this.published(blob, !physical.created);
    } finally {
      clearInterval(heartbeat);
      assets.releaseBlob(sha256, token);
    }
  }

  async ingest(input: { local_path?: string; url?: string; modality: Modality }) {
    if (Boolean(input.local_path) === Boolean(input.url))
      throw new Error('Provide one local_path or one HTTPS URL.');
    let staged: StagedAsset | undefined;
    try {
      staged = input.local_path
        ? await stageLocal(input.local_path, input.modality, this.options.stageOptions)
        : await stageRemote(input.url!, input.modality, this.options.stageOptions);
      return { ...(await this.publish(staged)), filename: staged.filename };
    } catch (error) {
      if (error instanceof AssetInputError || error instanceof DownloadHttpError) throw error;
      // Origin URLs, signed parameters, local paths and credentials must not enter a receipt.
      throw new Error(
        staged
          ? 'Could not persist media in the configured vault.'
          : 'Could not read the media source.',
      );
    } finally {
      await staged?.cleanup();
    }
  }

  async mirrorJob(targetId: string, job?: ClaimedJob): Promise<MirrorTelemetry> {
    const { store, stageOptions } = this.options;
    const asset = store.assets.getByBlock(targetId);
    const stats = counters();
    if (
      !asset ||
      asset.blob_sha256 ||
      !asset.mirror_eligible ||
      (asset.hosting_type === 'external' && this.options.mirrorExternal === false)
    )
      return stats;
    const lease = () => {
      if (job && !store.jobs.renew(job)) throw new Error('Asset mirror lease expired.');
    };
    lease();
    if (!store.assets.beginAttempt(asset)) return stats;
    let reason = 'Could not prepare the media download.';
    let staged: StagedAsset | undefined;
    try {
      let url = asset.original_url;
      const refresh = async () => {
        reason = 'Could not refresh the Notion media block.';
        const fresh = await this.options.refreshBlock(asset);
        lease();
        if (!store.assets.refreshUrl(asset, fresh.original_url, fresh.url_expires_at)) return false;
        url = fresh.original_url;
        stats.refreshedExpiredUrls++;
        return true;
      };
      const stage = () => {
        reason = 'Could not download or validate the media.';
        return stageRemote(url, asset.modality, {
          ...stageOptions,
          onBytes: (count) => {
            stats.bytesTransferred += count;
            stageOptions.onBytes?.(count);
          },
        });
      };
      const hosted = asset.hosting_type === 'notion_hosted';
      const expiry = Date.parse(asset.url_expires_at ?? '');
      const now = this.options.now?.() ?? Date.now();
      if (hosted && (!Number.isFinite(expiry) || expiry <= now + 60_000) && !(await refresh()))
        return stats;
      try {
        staged = await stage();
      } catch (error) {
        if (!hosted || !(error instanceof DownloadHttpError) || ![401, 403].includes(error.status))
          throw error;
        if (!(await refresh())) return stats;
        staged = await stage();
      }
      lease();
      const current = store.assets.getByBlock(targetId);
      if (
        !current?.mirror_eligible ||
        current.binding_version !== asset.binding_version ||
        current.blob_sha256
      )
        return stats;
      reason = 'Could not persist or bind the mirrored media.';
      const result = await this.publish(staged);
      // Finish staging before the binding makes this durable job ineligible for retries.
      const finished = staged;
      staged = undefined;
      await finished.cleanup();
      lease();
      if (store.assets.bindBlob(asset, result.blob, result.persistentUri)) {
        stats.assetsMirrored++;
        if (result.deduplicated) stats.deduplicatedHits++;
      }
      return stats;
    } catch (error) {
      lease();
      if (error instanceof AssetInputError || error instanceof DownloadHttpError)
        reason = error.message;
      if (!store.assets.fail(asset, reason)) return stats;
      stats.failed++;
      throw new MirrorFailure(reason, stats);
    } finally {
      await staged?.cleanup();
    }
  }

  async mirrorAssets(
    input: { asset_id?: string; page_id?: string } = {},
  ): Promise<MirrorTelemetry> {
    if (input.asset_id !== undefined && input.page_id !== undefined)
      throw new Error('Provide one asset ID, one page ID, or neither.');
    const { store } = this.options;
    const requested = input.asset_id === undefined ? null : store.assets.getById(input.asset_id);
    if (input.asset_id !== undefined && !requested)
      throw new Error('Media asset is outside the active index.');
    const page = input.page_id === undefined ? undefined : normalizeId(input.page_id);
    const targets = requested ? [requested] : page ? store.assets.list(page) : [];
    for (const asset of targets) {
      if (asset.mirror_eligible && !asset.blob_sha256) store.jobs.requestMirror(asset.block_id);
    }
    const cutoff = Date.now();
    const stats = counters();
    for (;;) {
      const job = store.jobs.claimMirror(requested?.block_id, page, cutoff);
      if (!job) break;
      let result: MirrorTelemetry;
      try {
        result = await runWithLease(store.jobs, job, () => this.mirrorJob(job.target_id, job));
      } catch (error) {
        if (!(error instanceof MirrorFailure)) throw error;
        result = error.telemetry;
      }
      for (const key of Object.keys(stats) as (keyof MirrorTelemetry)[]) stats[key] += result[key];
    }
    return stats;
  }
}
