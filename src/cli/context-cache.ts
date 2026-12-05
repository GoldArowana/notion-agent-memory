import { setTimeout as delay } from 'node:timers/promises';
import { OpenAICompatibleEmbeddings } from '../ai/embeddings.js';
import type { loadConfig } from '../config.js';
import { HybridSearch } from '../search/hybrid-search.js';
import { MemoryRanking, loadMemoryRankingConfig } from '../search/memory-ranking.js';
import { compileContextBrief, type ContextBriefInput } from '../service/context-brief.js';
import { ProspectiveMemory } from '../service/prospective-memory.js';
import type { SyncEngine } from '../sync/sync-engine.js';
import { SqliteStore } from '../storage/sqlite-store.js';
import { AutoSyncCoordinator } from '../sync/auto-sync.js';
import type { ContextOptions } from './context.js';

async function refreshCache(
  store: SqliteStore,
  config: ReturnType<typeof loadConfig> | undefined,
  options: ContextOptions,
): Promise<string[]> {
  if (!config) return ['Notion token unavailable. Serving cached context.'];
  const controller = new AbortController();
  let scan: ReturnType<SyncEngine['sync']> | undefined;
  const coordinator = new AutoSyncCoordinator(
    store,
    {
      sync: (input) => {
        scan = (async () => {
          const [{ NotionApiClient }, { SyncEngine }] = await Promise.all([
            import('../notion/api-client.js'),
            import('../sync/sync-engine.js'),
          ]);
          const signal = controller.signal;
          const api = new NotionApiClient({
            ...config,
            async fetch(url, init) {
              const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
              requestSignal.throwIfAborted();
              let rejectOnAbort!: (reason: unknown) => void;
              const cancelled = new Promise<never>((_, reject) => {
                rejectOnAbort = reject;
              });
              const onAbort = () => rejectOnAbort(requestSignal.reason);
              requestSignal.addEventListener('abort', onAbort, { once: true });
              try {
                return await Promise.race([
                  (options.fetch ?? fetch)(url, { ...init, signal: requestSignal }),
                  cancelled,
                ]);
              } finally {
                requestSignal.removeEventListener('abort', onAbort);
              }
            },
            sleep: (ms) => delay(ms, undefined, { signal }),
          });
          store.ensureSources(
            config.dataSourceId,
            config.extraDataSourceIds,
            config.extraDataSourceRoles,
          );
          return new SyncEngine(store, api).sync(input);
        })();
        return scan;
      },
    },
    config.autoSyncStaleSeconds || 300,
  );
  try {
    // A newly configured source has no registry row or sync watermark yet.
    const registered = new Set(store.dataSources().map((source) => source.data_source_id));
    const result = await coordinator.ensureFresh({
      force: [config.dataSourceId, ...config.extraDataSourceIds].some((id) => !registered.has(id)),
      timeoutMs: options.syncTimeoutMs ?? 1800,
    });
    return result.reason === 'degraded' ? [result.error] : [];
  } finally {
    // A one-shot CLI owns its SQLite connection. Stop pending requests and retry
    // sleeps and finish the scan before returning the cached brief and closing it.
    controller.abort();
    await scan?.catch(() => {});
  }
}

interface CacheRequest {
  config: ReturnType<typeof import('../cache-config.js').loadCacheConfig>;
  env: NodeJS.ProcessEnv;
  input: ContextBriefInput;
  shouldSync: boolean;
  options: ContextOptions;
}

export async function compileFromCache({ config, env, input, shouldSync, options }: CacheRequest) {
  const syncConfig =
    shouldSync && env.NOTION_TOKEN?.trim()
      ? (await import('../config.js')).loadConfig(env)
      : undefined;
  const store = new SqliteStore(config.cachePath, {
    mirrorExternalMedia: syncConfig?.mirrorExternalMedia ?? true,
  });
  try {
    store.selectSources(config.dataSourceId, config.extraDataSourceIds);
    const warnings = shouldSync ? await refreshCache(store, syncConfig, options) : [];
    // A hook can run before the network is available. Lexical retrieval and
    // reminder matching stay local even when the MCP server uses remote encoders.
    const local = new OpenAICompatibleEmbeddings({});
    const ranking = new MemoryRanking(
      store,
      new HybridSearch(store, local),
      loadMemoryRankingConfig(env),
    );
    const reminders = new ProspectiveMemory(store, null, local, false);
    const brief = await compileContextBrief(
      {
        bootstrapEntries: ranking.bootstrapEntries.bind(ranking),
        selectContext: ranking.selectContext.bind(ranking),
        recall: ranking.recall.bind(ranking),
        prepareAlerts: reminders.prepare.bind(reminders),
        warnings,
      },
      input,
    );
    return {
      brief,
      empty:
        brief.stats.included_core + brief.stats.included_other + brief.stats.recalled_count === 0 &&
        !store.hasActivePages(),
    };
  } finally {
    store.close();
  }
}
