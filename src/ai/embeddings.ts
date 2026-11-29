import { createHash } from 'node:crypto';
import { baseUrl, object, postProviderJson } from './provider-http.js';

export interface EmbeddingConfig {
  aiBaseUrl?: string;
  aiApiKey?: string;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
}

export interface RetrievalProvider {
  readonly embeddingModel: string | null;
  readonly embeddingDimensions: number | null;
  /** Identifies the actual vector space independently of credential rotation. */
  readonly embeddingProfile?: string;
  readonly rerankModel: string | null;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>;
  rerank(
    query: string,
    documents: readonly string[],
    topN: number,
    signal?: AbortSignal,
  ): Promise<{ index: number; score: number }[]>;
}

const maxDimensions = 65_536;

function validateDimensions(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxDimensions)
    throw new Error('KB_EMBEDDING_DIMENSIONS must be an integer between 1 and ' + maxDimensions);
  return value;
}

export function loadEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const config: EmbeddingConfig = {};
  for (const [field, name] of [
    ['aiBaseUrl', 'KB_AI_BASE_URL'],
    ['aiApiKey', 'KB_AI_API_KEY'],
    ['embeddingBaseUrl', 'KB_EMBEDDING_BASE_URL'],
    ['embeddingApiKey', 'KB_EMBEDDING_API_KEY'],
    ['embeddingModel', 'KB_EMBEDDING_MODEL'],
    ['rerankBaseUrl', 'KB_RERANK_BASE_URL'],
    ['rerankApiKey', 'KB_RERANK_API_KEY'],
    ['rerankModel', 'KB_RERANK_MODEL'],
  ] as const) {
    const value = env[name]?.trim();
    if (value) config[field] = value;
  }
  const dimensions = env.KB_EMBEDDING_DIMENSIONS?.trim();
  if (dimensions)
    config.embeddingDimensions = validateDimensions(
      /^\d+$/.test(dimensions) ? Number(dimensions) : NaN,
    );
  return config;
}

function configured(base: string, key: string | undefined): boolean {
  return !!key || ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(base).hostname);
}

function checkTexts(texts: readonly string[], maxItems: number) {
  if (!texts.length || texts.length > maxItems)
    throw new Error('Invalid number of retrieval inputs (maximum ' + maxItems + ')');
  let bytes = 0;
  for (const text of texts) {
    if (typeof text !== 'string' || !text.trim())
      throw new Error('Retrieval inputs must be nonempty text');
    bytes += Buffer.byteLength(text);
    if (bytes > 16 * 1024 * 1024) throw new Error('Retrieval inputs exceed 16 MiB');
  }
}

export class OpenAICompatibleEmbeddings implements RetrievalProvider {
  readonly embeddingModel: string | null;
  readonly embeddingDimensions: number | null;
  readonly embeddingProfile?: string;
  readonly rerankModel: string | null;
  private readonly embeddingBase: string;
  private readonly rerankBase: string;
  private readonly embeddingKey: string | undefined;
  private readonly rerankKey: string | undefined;

  constructor(config: EmbeddingConfig) {
    const aiBase = baseUrl(config.aiBaseUrl ?? 'https://api.openai.com/v1', 'KB_AI_BASE_URL');
    this.embeddingBase = baseUrl(config.embeddingBaseUrl ?? aiBase, 'KB_EMBEDDING_BASE_URL');
    this.rerankBase = baseUrl(config.rerankBaseUrl ?? this.embeddingBase, 'KB_RERANK_BASE_URL');
    const aiKey = config.aiApiKey?.trim();
    const dedicatedKey = config.embeddingApiKey?.trim();
    // API prefixes may represent different tenants on the same host.
    this.embeddingKey = dedicatedKey || (this.embeddingBase === aiBase ? aiKey : undefined);
    this.rerankKey =
      config.rerankApiKey?.trim() ||
      (this.rerankBase === this.embeddingBase ? this.embeddingKey : undefined) ||
      (this.rerankBase === aiBase ? aiKey : undefined);
    const requestedModel =
      config.embeddingModel?.trim() || (dedicatedKey ? 'text-embedding-3-small' : null);
    this.embeddingModel = configured(this.embeddingBase, this.embeddingKey) ? requestedModel : null;
    this.embeddingDimensions =
      config.embeddingDimensions === undefined
        ? null
        : validateDimensions(config.embeddingDimensions);
    if (this.embeddingModel)
      this.embeddingProfile = createHash('sha256')
        .update(JSON.stringify([this.embeddingBase, this.embeddingModel, this.embeddingDimensions]))
        .digest('hex');
    this.rerankModel = configured(this.rerankBase, this.rerankKey)
      ? config.rerankModel?.trim() || null
      : null;
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (!this.embeddingModel) throw new Error('Embedding provider is unconfigured');
    checkTexts(texts, 64);
    const reply = await postProviderJson(
      this.embeddingBase + '/embeddings',
      this.embeddingKey,
      JSON.stringify({
        model: this.embeddingModel,
        input: texts,
        ...(this.embeddingDimensions === null ? {} : { dimensions: this.embeddingDimensions }),
      }),
      signal ? { signal } : {},
      60_000,
    );
    if (!Array.isArray(reply.data) || reply.data.length !== texts.length)
      throw new Error('Embedding provider returned an incomplete batch');
    const vectors = new Array<number[]>(texts.length);
    let dimensions = this.embeddingDimensions;
    for (const item of reply.data) {
      const { index, embedding } = object(item);
      if (
        typeof index !== 'number' ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= texts.length ||
        vectors[index] !== undefined
      )
        throw new Error('Embedding provider returned an invalid input index');
      if (
        !Array.isArray(embedding) ||
        embedding.length === 0 ||
        embedding.length > maxDimensions ||
        (dimensions !== null && embedding.length !== dimensions) ||
        !embedding.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
        !embedding.some((v) => v !== 0)
      )
        throw new Error('Embedding provider returned an invalid vector or inconsistent dimensions');
      dimensions = embedding.length;
      vectors[index] = embedding;
    }
    return vectors;
  }

  async rerank(
    query: string,
    documents: readonly string[],
    topN: number,
    signal?: AbortSignal,
  ): Promise<{ index: number; score: number }[]> {
    if (!this.rerankModel) throw new Error('Reranker is unconfigured');
    checkTexts([query], 1);
    checkTexts(documents, 100);
    if (!Number.isSafeInteger(topN) || topN < 1 || topN > documents.length)
      throw new Error('Invalid reranker top_n');
    const reply = await postProviderJson(
      this.rerankBase + '/rerank',
      this.rerankKey,
      JSON.stringify({ model: this.rerankModel, query, documents, top_n: topN }),
      signal ? { signal } : {},
      15_000,
    );
    const rows = reply.results ?? reply.data;
    if (!Array.isArray(rows) || rows.length < topN || rows.length > documents.length)
      throw new Error('Reranker returned an invalid result count');
    const seen = new Set<number>();
    return rows
      .map((item) => {
        const row = object(item);
        const index = row.index,
          score = row.relevance_score ?? row.score;
        if (
          typeof index !== 'number' ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= documents.length ||
          seen.has(index) ||
          typeof score !== 'number' ||
          !Number.isFinite(score)
        )
          throw new Error('Reranker returned an invalid index or relevance score');
        seen.add(index);
        return { index, score };
      })
      .slice(0, topN);
  }
}
