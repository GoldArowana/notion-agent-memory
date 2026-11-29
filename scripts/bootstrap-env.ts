import { OpenAICompatibleEmbeddings } from '#runtime/ai/embeddings';
import { loadConfig } from '#runtime/config';
import { NotionApiClient } from '#runtime/notion/api-client';
import { EmbeddingIndex } from '#runtime/search/embedding-index';
import { KnowledgeService } from '#runtime/service/knowledge-service';
import { SqliteStore } from '#runtime/storage/sqlite-store';

export { writeBootstrapEnv } from './bootstrap-env-file.ts';

class WarmupError extends Error {}

/** Use the same handlers as kb_sync, kb_status and kb_index_embeddings. Sync consumes
 * Notion cursors internally. Repeat a partial pass only while the backlog shrinks. */
export async function warmCache(
  service: Pick<KnowledgeService, 'sync' | 'status' | 'indexEmbeddings'>,
) {
  let previous = Infinity;
  for (;;) {
    const { pagesDeferred } = await service.sync({ mode: 'full' });
    if (!pagesDeferred) break;
    if (pagesDeferred >= previous)
      throw new WarmupError(
        `Notion sync stalled with ${pagesDeferred} deferred pages. Retry after edits settle.`,
      );
    previous = pagesDeferred;
  }
  let { counts, embeddings } = service.status();
  if (counts.fts_chunks < counts.sources + counts.blocks)
    throw new WarmupError(
      'The FTS index has fewer documents than the active Notion pages and blocks.',
    );
  const model = embeddings.embeddingModel;
  if (model) {
    previous = embeddings.totalChunks - embeddings.embeddedChunks;
    for (;;) {
      const { failed, pendingChunks } = await service.indexEmbeddings();
      ({ counts, embeddings } = service.status());
      const pending = embeddings.totalChunks - embeddings.embeddedChunks;
      if (failed)
        throw new WarmupError(
          `Embedding warmup failed for ${failed} jobs. ${pending} chunks are pending.`,
        );
      if (model !== embeddings.embeddingModel || pending < 0)
        throw new WarmupError(
          'The embedding space changed during warmup. Retry with the current configuration.',
        );
      if (pending === 0 && pendingChunks === 0) break;
      if (pending >= previous)
        throw new WarmupError(`Embedding warmup stalled. ${pending} chunks are pending.`);
      previous = pending;
    }
  }
  return {
    pages: counts.sources,
    blocks: counts.blocks,
    ftsChunks: counts.fts_chunks,
    embeddings: {
      status: model ? ('indexed' as const) : ('skipped_unconfigured' as const),
      totalChunks: embeddings.totalChunks,
      embeddedChunks: embeddings.embeddedChunks,
    },
  };
}

export async function warmNotion(env: NodeJS.ProcessEnv) {
  const config = loadConfig({ ...env, KB_TRANSPORT: 'stdio', KB_WEBHOOK_PORT: '' });
  const store = new SqliteStore(config.cachePath, {
    mirrorExternalMedia: config.mirrorExternalMedia,
  });
  try {
    const embeddings = new EmbeddingIndex(store, new OpenAICompatibleEmbeddings(config.embeddings));
    const service = new KnowledgeService(store, new NotionApiClient(config), {
      ...config,
      embeddings,
      enableWrites: false,
    });
    embeddings.prepare();
    return await warmCache(service);
  } catch (error) {
    if (error instanceof WarmupError) throw error;
    // Upstream failures can mention private content. Keep their payload out of CLI output.
    throw new Error(
      'Could not warm the Notion cache. Check the cache, integration and embedding configuration.',
    );
  } finally {
    store.close();
  }
}
