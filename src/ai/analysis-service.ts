import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssetVault } from '../assets/vault.js';
import { normalizeId } from '../domain/types.js';
import type { AssetBlob, LocalAsset, StoredAsset } from '../storage/asset-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { runWithLease, type ClaimedJob } from '../storage/sync-jobs.js';
import type { Extraction, MultimodalProvider, PerceptionInput } from './provider.js';
import { filterSegments, temporalWindows } from './segments.js';

type Binding = StoredAsset | LocalAsset;
type Modality = PerceptionInput['modality'];
interface AnalysisOptions {
  store: SqliteStore;
  vault: AssetVault;
  provider: MultimodalProvider;
  maxBytes: number;
  enableWrites: boolean;
  autoEnrichNotion: boolean;
  enrich?: (
    asset: StoredAsset,
    extraction: Extraction,
    stillCurrent: () => boolean,
  ) => Promise<boolean>;
}
export interface AnalyzeInput {
  asset_id?: string;
  page_id?: string;
  force_reanalyze?: boolean;
  writeback_to_notion?: boolean;
}
export interface TimelineInput {
  asset_id?: string;
  block_id?: string;
  start_ms?: number;
  end_ms?: number;
  page_number?: number;
}

function counters() {
  return {
    assetsAnalyzed: 0,
    cacheHitsBySha256: 0,
    chunksCreated: 0,
    notionBlocksEnriched: 0,
    failed: 0,
  };
}
export type AnalysisTelemetry = ReturnType<typeof counters> & { requiresForceReanalyze?: true };
type ForceRequest = { revision: number; dispatch: string | null };
class UncertainInference extends Error {
  constructor() {
    super(
      'An earlier AI request may have been processed. Explicit force_reanalyze is required to retry.',
    );
  }
}
class AnalysisFailure extends Error {
  constructor(
    message: string,
    readonly telemetry: AnalysisTelemetry,
  ) {
    super(message);
  }
}

/** No dangling vault path or presigned URL is ever handed to an AI backend. */
async function withVerifiedFile<T>(
  vault: AssetVault,
  blob: AssetBlob,
  maxBytes: number,
  signal: AbortSignal,
  work: (path: string) => Promise<T>,
): Promise<T> {
  if (blob.storage_backend !== vault.backend || blob.byte_size <= 0 || blob.byte_size > maxBytes)
    throw new Error('Asset cannot be read from this vault or exceeds the configured size limit.');
  const dir = await mkdtemp(join(tmpdir(), 'notion-ai-'));
  const path = join(dir, 'input.' + (blob.storage_key.match(/\.([a-z0-9]{1,16})$/)?.[1] ?? 'bin'));
  try {
    const digest = createHash('sha256');
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > blob.byte_size) return done(new Error('Unexpected length of vault object'));
        digest.update(chunk);
        done(null, chunk);
      },
    });
    const source = await vault.createReadStream(blob.storage_key);
    await pipeline(source, check, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
      signal,
    });
    if (size !== blob.byte_size || digest.digest('hex') !== blob.sha256)
      throw new Error('Vault object does not match its stored checksum.');
    return await work(path);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export class AnalysisService {
  constructor(private readonly options: AnalysisOptions) {}

  status() {
    const { vision, asr } = this.options.provider.capabilities;
    return {
      status: vision || asr ? ('configured' as const) : ('unconfigured' as const),
      vision,
      asr,
    };
  }

  private supports(modality: Binding['modality']) {
    const { vision, asr } = this.options.provider.capabilities;
    return (
      (vision && (modality === 'image' || modality === 'pdf' || modality === 'video')) ||
      (asr && (modality === 'audio' || modality === 'video'))
    );
  }

  private current(binding: Binding) {
    const assets = this.options.store.assets;
    if (binding.block_id === null)
      return assets.getLocal(binding.asset_id)?.blob_sha256 === binding.blob_sha256;
    const live = assets.getByBlock(binding.block_id);
    return (
      live?.asset_id === binding.asset_id &&
      live.binding_version === binding.binding_version &&
      live.blob_sha256 === binding.blob_sha256
    );
  }

  private requireWriteback() {
    if (!this.options.enableWrites || !this.options.enrich)
      throw new Error('Notion writeback requires enabled writes and a companion adapter.');
  }

  private byId(id: string) {
    return this.options.store.assets.getById(id) ?? this.options.store.assets.getLocal(id);
  }

  /** Hold a renewable digest lease across staging and inference. A contender consumes the
   * committed result, including when two simultaneous force requests observed the same revision. */
  private async extract(
    asset: Binding,
    sha: string,
    modality: Modality,
    force: ForceRequest | undefined,
    stats: AnalysisTelemetry,
    job?: ClaimedJob,
  ) {
    const { store, vault, provider, maxBytes } = this.options;
    const cache = store.perception;
    const token = randomUUID();
    let waitMs = 30;
    const cachedResult = () => {
      const found = cache.get(sha);
      return found && (!force || found.revision > force.revision) ? found : null;
    };
    const applyHit = () => {
      const found = cachedResult();
      if (!found) return null;
      const n = asset.block_id === null ? 0 : cache.applyCached(asset);
      if (n !== null) {
        stats.cacheHitsBySha256++;
        stats.chunksCreated += n;
      }
      return found;
    };
    for (;;) {
      if (!this.current(asset)) return null;
      if (job && !store.jobs.renew(job)) throw new Error('Analysis job lease expired.');
      const hit = applyHit();
      if (hit) return hit;
      if (cache.claim(sha, token, Date.now())) break;
      await delay(waitMs);
      waitMs = Math.min(1000, waitMs * 2);
    }
    const controller = new AbortController();
    const renew = () => {
      try {
        if (
          !cache.renew(sha, token, Date.now()) ||
          (job && !store.jobs.renew(job)) ||
          !this.current(asset)
        )
          controller.abort();
      } catch {
        controller.abort();
      }
    };
    const heartbeat = setInterval(renew, 20_000);
    try {
      const hit = applyHit();
      if (hit) return hit;
      if (cache.dispatchId(sha) !== (force?.dispatch ?? null)) throw new UncertainInference();
      store.assets.bindVault(vault.identity);
      const blob = store.assets.getBlob(sha);
      if (!blob) throw new Error('Asset blob is unavailable.');
      let dispatched = false;
      const beforeRequest = () => {
        renew();
        controller.signal.throwIfAborted();
        // A process can exit after the provider receives the request and before
        // SQLite records its result. The marker outlives its worker lease.
        if (!dispatched && !cache.beginDispatch(sha, token, force?.dispatch ?? null))
          throw new UncertainInference();
        dispatched = true;
      };
      const result = await withVerifiedFile(
        vault,
        blob,
        maxBytes,
        controller.signal,
        async (path) => {
          renew();
          controller.signal.throwIfAborted();
          // Opaque adapters can dispatch immediately; instrumented ones validate
          // locally and invoke this hook before each actual HTTP request.
          if (!provider.reportsDispatch) beforeRequest();
          const input = {
            path,
            modality,
            mimeType: blob.mime_type,
            signal: controller.signal,
            beforeRequest,
          };
          return modality === 'image' || modality === 'pdf'
            ? provider.analyzeVisualOrPdf(input)
            : provider.analyzeAudioOrVideo(input);
        },
      );
      renew();
      if (!this.current(asset)) return null;
      controller.signal.throwIfAborted();
      if (result.modality !== modality)
        throw new Error('Unexpected modality in provider response.');
      if (!dispatched) beforeRequest(); // A fully local adapter may finish without any request.
      const n =
        asset.block_id === null
          ? cache.commitLocal(asset, token, result)
          : cache.commit(asset, token, result);
      if (n === null) return null;
      stats.assetsAnalyzed++;
      stats.chunksCreated += n;
      return cache.get(sha);
    } catch (error) {
      if (cache.dispatchId(sha) === token) throw new UncertainInference();
      throw error;
    } finally {
      clearInterval(heartbeat);
      cache.release(sha, token);
    }
  }

  private async process(
    asset: Binding,
    force: ForceRequest | undefined,
    writeback: boolean,
    job?: ClaimedJob,
  ) {
    const stats: AnalysisTelemetry = counters();
    const sha = asset.blob_sha256;
    if (!sha || asset.modality === 'file' || !this.current(asset)) return stats;
    let reason =
      'AI extraction failed. Check the vault, model configuration and provider availability.';
    try {
      const result = await this.extract(asset, sha, asset.modality, force, stats, job);
      if (result && writeback && asset.block_id !== null) {
        reason = 'The extraction is cached, but the Notion companion could not be updated.';
        const stillCurrent = () =>
          this.current(asset) &&
          this.options.store.perception.revision(sha) === result.revision &&
          (!job || this.options.store.jobs.renew(job));
        const temporal =
          (asset.modality === 'audio' || asset.modality === 'video') &&
          (result.modality === 'audio' || result.modality === 'video');
        const display = temporal ? { ...result, modality: asset.modality } : result;
        if (stillCurrent() && (await this.options.enrich!(asset, display, stillCurrent)))
          stats.notionBlocksEnriched++;
      }
      return stats;
    } catch (error) {
      if (!this.current(asset)) return stats;
      if (error instanceof UncertainInference) {
        reason = error.message;
        stats.requiresForceReanalyze = true;
      }
      if (
        asset.block_id !== null &&
        !stats.assetsAnalyzed &&
        !stats.cacheHitsBySha256 &&
        (!job || this.options.store.jobs.renew(job))
      )
        this.options.store.perception.markFailed(asset, reason);
      stats.failed++;
      // Provider responses can contain extracted text, presigned URLs or credentials.
      throw new AnalysisFailure(reason, stats);
    }
  }

  async analyzeJob(blockId: string, job: ClaimedJob) {
    const asset = this.options.store.assets.getByBlock(blockId);
    if (!asset || !asset.blob_sha256) return counters();
    if (!this.supports(asset.modality))
      throw new Error('AI provider is unconfigured for this modality.');
    const writeback = this.options.autoEnrichNotion && this.options.enableWrites;
    if (writeback) this.requireWriteback();
    return this.process(asset, undefined, writeback, job);
  }

  async analyzeAssets(input: AnalyzeInput = {}): Promise<AnalysisTelemetry> {
    const { store, provider, autoEnrichNotion, enableWrites } = this.options;
    if (input.asset_id !== undefined && input.page_id !== undefined)
      throw new Error('Provide one asset ID, one page ID, or neither.');
    if (this.status().status === 'unconfigured')
      throw new Error(
        'AI provider is unconfigured. Configure KB_AI_API_KEY or KB_ASR_API_KEY and its model endpoint.',
      );
    const writeback = input.writeback_to_notion ?? (autoEnrichNotion && enableWrites);
    if (writeback) this.requireWriteback();
    const stats: AnalysisTelemetry = counters();
    const collect = async (work: () => Promise<AnalysisTelemetry>) => {
      let result: AnalysisTelemetry;
      try {
        result = await work();
      } catch (error) {
        if (!(error instanceof AnalysisFailure)) throw error;
        result = error.telemetry;
      }
      for (const key of Object.keys(counters()) as (keyof ReturnType<typeof counters>)[])
        stats[key] += result[key];
      if (result.requiresForceReanalyze) stats.requiresForceReanalyze = true;
    };
    // Snapshot the revision once per request, including pages with repeated copies of one file.
    const revisions = new Map<string, ForceRequest>();
    const revision = (sha: string) => {
      if (!input.force_reanalyze) return undefined;
      if (!revisions.has(sha))
        revisions.set(sha, {
          revision: store.perception.revision(sha) ?? 0,
          dispatch: store.perception.recoverableDispatchId(sha),
        });
      return revisions.get(sha);
    };
    if (input.asset_id !== undefined || input.page_id !== undefined) {
      let targets: Binding[];
      if (input.asset_id !== undefined) {
        const target = this.byId(input.asset_id);
        if (!target) throw new Error('Media asset is outside the active index.');
        if (!target.blob_sha256) throw new Error('Mirror this asset before analyzing it.');
        if (!this.supports(target.modality))
          throw new Error(
            'AI analysis is unavailable for this modality and provider configuration.',
          );
        if (target.block_id === null && input.writeback_to_notion)
          throw new Error('This local-only asset has no Notion block for writeback.');
        targets = [target];
      } else {
        const pageId = normalizeId(input.page_id!);
        if (store.pageFingerprint(pageId)?.status !== 'active')
          throw new Error('Page is outside the active index.');
        targets = [...store.assets.list(pageId), ...store.assets.listLocal(pageId)].filter(
          (asset) => asset.blob_sha256 && this.supports(asset.modality),
        );
      }
      for (const asset of targets) revision(asset.blob_sha256!);
      for (const asset of targets) {
        const requested = revision(asset.blob_sha256!);
        if (asset.block_id === null) {
          await collect(() => this.process(asset, requested, false));
          continue;
        }
        let waitMs = 30;
        while (this.current(asset)) {
          const job = store.jobs.claimTargetAnalysis(asset.block_id, provider.capabilities);
          if (job) {
            await collect(() =>
              runWithLease(store.jobs, job, () => this.process(asset, requested, writeback, job)),
            );
            break;
          }
          await delay(waitMs);
          waitMs = Math.min(1000, waitMs * 2);
        }
      }
    } else {
      const dueByMs = Date.now();
      for (;;) {
        const job = store.jobs.claimAnalysis(provider.capabilities, { dueByMs });
        if (!job) break;
        await collect(() =>
          runWithLease(store.jobs, job, async () => {
            const asset = store.assets.getByBlock(job.target_id);
            return asset?.blob_sha256
              ? this.process(asset, revision(asset.blob_sha256), writeback, job)
              : counters();
          }),
        );
      }
    }
    return stats;
  }

  timeline(input: TimelineInput) {
    if ((input.asset_id !== undefined) === (input.block_id !== undefined))
      throw new Error('Supply exactly one asset ID or block ID.');
    const store = this.options.store;
    const asset =
      input.asset_id === undefined
        ? store.assets.getByBlock(normalizeId(input.block_id!))
        : this.byId(input.asset_id);
    if (!asset?.blob_sha256)
      throw new Error('Analyzed media is outside the active index or has not been mirrored.');
    const result = store.perception.get(asset.blob_sha256);
    if (!result) throw new Error('Asset has no AI extraction. Run kb_analyze_assets first.');
    if (input.page_number !== undefined && asset.modality !== 'pdf')
      throw new Error('A page number requires a PDF.');
    if (
      (input.start_ms !== undefined || input.end_ms !== undefined) &&
      asset.modality !== 'audio' &&
      asset.modality !== 'video'
    )
      throw new Error('Time ranges require audio or video.');
    const segments = filterSegments(result.structured_segments, input);
    const timed = result.structured_segments.filter((s) => 'start_ms' in s);
    const chapters = filterSegments(temporalWindows(timed), input);
    const filtered =
      input.start_ms !== undefined || input.end_ms !== undefined || input.page_number !== undefined;
    return {
      asset_id: asset.asset_id,
      block_id: asset.block_id,
      page_id: asset.page_id,
      blob_sha256: asset.blob_sha256,
      modality: asset.modality,
      provider_model: result.provider_model,
      extracted_at: result.extracted_at,
      summary: result.summary,
      full_text: filtered ? segments.map((s) => s.text).join('\n') : result.full_text,
      extracted_tags: result.extracted_tags,
      segments,
      chapters,
    };
  }
}
