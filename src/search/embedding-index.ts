import type { RetrievalProvider } from '../ai/embeddings.js';
import { normalizeId } from '../domain/types.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { runWithLease, type ClaimedJob } from '../storage/sync-jobs.js';
import { normalizeVector, type EmbeddingChunk } from './vector-store.js';

type Provider = Pick<
  RetrievalProvider,
  'embeddingModel' | 'embeddingDimensions' | 'embeddingProfile' | 'embed'
>;

export interface IndexScope {
  page_id?: string;
  data_source_id?: string;
}

interface Work {
  chunksEmbedded: number;
  embeddingCalls: number;
  staleChunks: number;
}

const maxInputs = 64;
// Leave room for the JSON representation of full-precision numbers under the
// provider's 16 MiB response limit, including on large configured dimensions.
const maxBatchComponents = 512 * 1024;
// A conservative byte limit also bounds token count for byte-level tokenizers.
// Large OCR and document chunks keep their complete contents and single citation.
const passageBytes = 4096;

/** Split on scalar boundaries, preferring whitespace where available. */
function* passages(text: string, split: boolean): Generator<string> {
  if (!split) {
    if (text.trim()) yield text;
    return;
  }
  let start = 0;
  while (start < text.length) {
    let end = start,
      boundary = start,
      size = 0;
    while (end < text.length) {
      const cp = text.codePointAt(end)!;
      const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (size + bytes > passageBytes) break;
      size += bytes;
      end += cp > 0xffff ? 2 : 1;
      if (size >= passageBytes / 2 && (cp === 32 || cp === 10 || cp === 13 || cp === 9))
        boundary = end;
    }
    if (end < text.length && boundary > start) end = boundary;
    const part = text.slice(start, end);
    if (part.trim()) yield part;
    start = end;
  }
}

export class EmbeddingIndex {
  private prepared = false;
  constructor(
    private readonly store: SqliteStore,
    private readonly provider: Provider,
  ) {}

  private get dimensions(): number | undefined {
    return this.provider.embeddingDimensions ?? undefined;
  }

  private get batchSize(): number {
    return Math.min(maxInputs, Math.floor(maxBatchComponents / (this.dimensions ?? 1)));
  }

  /** A process adopts its configured model once, after the data source registry is bound. */
  prepare(): void {
    if (this.prepared) return;
    const model = this.provider.embeddingModel;
    if (model) {
      const changed = this.store.vectors.activate(
        model,
        this.dimensions,
        this.provider.embeddingProfile ?? '',
      );
      const pages = this.store.vectors.pendingPages(model, this.dimensions);
      this.store.jobs.requestEmbeddings(pages, changed);
    }
    this.prepared = true;
  }

  status(scope?: IndexScope) {
    return this.store.vectors.coverage(
      this.provider.embeddingModel,
      this.dimensions,
      scope,
      this.provider.embeddingProfile ?? '',
    );
  }

  isActive(): boolean {
    const model = this.provider.embeddingModel;
    return (
      model !== null &&
      this.store.vectors.isActive(model, this.dimensions, this.provider.embeddingProfile ?? '')
    );
  }

  private assertActive(): string {
    const model = this.provider.embeddingModel;
    if (!model)
      throw new Error(
        'Embedding provider is unconfigured. Set KB_EMBEDDING_MODEL and configure its endpoint.',
      );
    if (!this.isActive())
      throw new Error(
        'The cache embedding profile changed. Use matching provider settings for processes sharing the cache.',
      );
    return model;
  }

  private async vectors(
    chunks: EmbeddingChunk[],
    stats: Work,
    canSend: () => boolean,
  ): Promise<ArrayLike<number>[] | null> {
    const results: ArrayLike<number>[] = [];
    const sums = new Map<number, Float64Array>();
    const split = chunks.map((chunk) => Buffer.byteLength(chunk.content_text) > passageBytes);
    const texts: string[] = [],
      owners: number[] = [];
    let dispatched = false;
    const flush = async () => {
      if (!canSend()) return false;
      if (dispatched && !this.store.vectors.areCurrent(chunks)) {
        // A block may have been removed while the provider held the preceding
        // passages. Leave any surviving siblings on the page's durable queue.
        this.store.jobs.requestEmbeddings([chunks[0]!.page_id], true);
        return false;
      }
      dispatched = true;
      stats.embeddingCalls++;
      const vectors = await this.provider.embed([...texts]);
      if (vectors.length !== texts.length) throw new Error('Incomplete embedding response');
      for (const [i, vector] of vectors.entries()) {
        const owner = owners[i]!;
        if (!split[owner]) {
          results[owner] = vector;
          continue;
        }
        // Pool unit vectors by the number of UTF-8 bytes represented by each passage.
        const unit = normalizeVector(vector);
        results[owner] ??= unit;
        let sum = sums.get(owner);
        if (!sum) {
          sum = new Float64Array(unit.length);
          sums.set(owner, sum);
        }
        if (sum.length !== unit.length) throw new Error('Inconsistent embedding dimensions');
        const weight = Buffer.byteLength(texts[i]!);
        for (let j = 0; j < unit.length; j++) sum[j] = sum[j]! + unit[j]! * weight;
      }
      texts.length = 0;
      owners.length = 0;
      return true;
    };
    for (const [index, chunk] of chunks.entries()) {
      for (const text of passages(chunk.content_text, split[index]!)) {
        texts.push(text);
        owners.push(index);
        if (texts.length === this.batchSize && !(await flush())) return null;
      }
    }
    if (texts.length && !(await flush())) return null;
    // Exactly opposite, equally weighted passages have no mean direction.
    // Use the first passage as that chunk's deterministic representative.
    for (const [owner, sum] of sums) {
      if (sum.some((value) => value !== 0)) results[owner] = sum;
    }
    if (results.length !== chunks.length || chunks.some((_, i) => !results[i]))
      throw new Error('Empty chunk cannot be embedded');
    return results;
  }

  async embedJob(
    pageId: string,
    job: ClaimedJob,
    stats: Work = { chunksEmbedded: 0, embeddingCalls: 0, staleChunks: 0 },
  ): Promise<Work> {
    const model = this.provider.embeddingModel;
    const id = normalizeId(pageId);
    if (job.job_type !== 'embed_chunks' || job.target_id !== id)
      throw new Error('Invalid embedding job target');
    const canSend = () => {
      if (!this.store.jobs.renew(job)) throw new Error('Embedding job lease expired');
      return this.isActive() && this.store.pageFingerprint(id)?.status === 'active';
    };
    if (!model) throw new Error('Embedding provider is unconfigured');
    while (canSend()) {
      const chunks = this.store.vectors.pending(id, model, this.dimensions, this.batchSize);
      if (!chunks.length) break;
      const vectors = await this.vectors(chunks, stats, canSend);
      const saved =
        vectors && canSend() ? this.store.vectors.save(model, chunks, vectors, this.dimensions) : 0;
      stats.chunksEmbedded += saved;
      stats.staleChunks += chunks.length - saved;
      // Changes concurrent with the request have a durable follow-up. Yield the page
      // rather than repeatedly paying to embed an actively edited chunk.
      if (saved !== chunks.length) break;
    }
    return stats;
  }

  async index(input: IndexScope = {}) {
    this.prepare();
    const model = this.assertActive();
    const scope: IndexScope = {};
    if (input.page_id !== undefined) {
      scope.page_id = normalizeId(input.page_id);
      if (this.store.pageFingerprint(scope.page_id)?.status !== 'active')
        throw new Error('Page is outside the active index');
    }
    if (input.data_source_id !== undefined) {
      scope.data_source_id = normalizeId(input.data_source_id);
      if (!this.store.isSourceActive(scope.data_source_id))
        throw new Error('Data source is outside the active index');
    }
    const before = this.status(scope);
    const targets = this.store.vectors.pendingPages(model, this.dimensions, scope);
    this.store.jobs.requestEmbeddings(targets, true);
    const result = {
      totalChunks: before.totalChunks,
      cacheHits: before.embeddedChunks,
      chunksEmbedded: 0,
      embeddingCalls: 0,
      staleChunks: 0,
      failed: 0,
      pendingChunks: 0,
    };
    const dueByMs = Date.now();
    for (;;) {
      const job = this.store.jobs.claimEmbedding({ ...scope, dueByMs }, () => this.isActive());
      if (!job) break;
      try {
        await runWithLease(this.store.jobs, job, () => this.embedJob(job.target_id, job, result));
      } catch {
        result.failed++;
      }
    }
    this.assertActive();
    const after = this.status(scope);
    result.pendingChunks = after.totalChunks - after.embeddedChunks;
    return result;
  }
}
