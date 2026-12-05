import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from '../config.js';
import { OpenAICompatibleEmbeddings } from '../ai/embeddings.js';
import { OpenAICompatibleMemoryModel } from '../ai/memory-model.js';
import { EmbeddingIndex } from '../search/embedding-index.js';
import { HybridSearch } from '../search/hybrid-search.js';
import { MemoryRanking } from '../search/memory-ranking.js';
import { startHttpDaemon } from '../transports/http-server.js';
import { AnalysisService } from '../ai/analysis-service.js';
import { enrichNotionCompanion } from '../ai/notion-enrichment.js';
import { OpenAICompatibleProvider } from '../ai/provider.js';
import { AssetMirrorService } from '../assets/mirror-service.js';
import { LocalFsVault, S3CompatibleVault } from '../assets/vault.js';
import { createMcpServer } from '../mcp/server.js';
import { NotionApiClient } from '../notion/api-client.js';
import { KnowledgeService } from '../service/knowledge-service.js';
import { compileContextBrief } from '../service/context-brief.js';
import { MemoryLifecycle } from '../service/memory-lifecycle.js';
import { MemoryExpansion } from '../service/memory-expansion.js';
import { ProspectiveMemory } from '../service/prospective-memory.js';
import type { MemoryTools } from '../mcp/memory-tools.js';
import { Consolidation } from '../service/consolidation.js';
import { SqliteStore } from '../storage/sqlite-store.js';
import { AutoSyncCoordinator } from '../sync/auto-sync.js';
import { SyncScheduler, runSyncJob } from '../sync/scheduler.js';
import { scheduleReflection } from '../sync/reflection-timer.js';
import { createWebhookHandler, verificationTokenFile } from '../sync/webhook-receiver.js';

function report(error: unknown) {
  console.error(error instanceof Error ? error.message : 'Knowledge server error');
}

export async function runServer(standalone = false, env: NodeJS.ProcessEnv = process.env) {
  const config = loadConfig(env);
  if (
    standalone &&
    config.transport === 'stdio' &&
    !config.webhookPort &&
    !config.intervalSeconds &&
    !config.consolidationIntervalSeconds
  )
    throw new Error(
      '--sync-worker requires KB_WEBHOOK_PORT, KB_BACKGROUND_SYNC_INTERVAL_SECONDS or KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS',
    );

  const store = new SqliteStore(config.cachePath, {
    mirrorExternalMedia: config.mirrorExternalMedia,
  });
  const api = new NotionApiClient(config);
  const vault = config.s3 ? new S3CompatibleVault(config.s3) : new LocalFsVault(config.assetDir);
  const assets = new AssetMirrorService({
    store,
    vault,
    refreshBlock: (asset) => api.refreshHostedAsset(asset),
    stageOptions: { maxBytes: config.maxBytes, ingestRoots: config.ingestRoots },
    mirrorExternal: config.mirrorExternalMedia,
  });
  const provider = new OpenAICompatibleProvider(config.ai);
  const analysis = new AnalysisService({
    store,
    vault,
    provider,
    maxBytes: config.maxBytes,
    enableWrites: config.enableWrites,
    autoEnrichNotion: config.autoEnrichNotion,
    ...(config.enableWrites
      ? {
          enrich: (asset, extraction, stillCurrent) =>
            enrichNotionCompanion(
              store.perception.companions,
              api,
              asset,
              extraction,
              stillCurrent,
            ),
        }
      : {}),
  });
  const retrievalProvider = new OpenAICompatibleEmbeddings(config.embeddings);
  const embeddings = new EmbeddingIndex(store, retrievalProvider);
  const hybrid = new HybridSearch(store, retrievalProvider);
  const service = new KnowledgeService(store, api, {
    ...config,
    assets,
    analysis,
    embeddings,
    hybrid,
  });
  embeddings.prepare();
  const model = new OpenAICompatibleMemoryModel(config.ai);
  const ranking = new MemoryRanking(store, hybrid, config.memoryRanking);
  const lifecycle = new MemoryLifecycle(store, service, model);
  const reflection = new Consolidation(store, lifecycle, model, config.enableWrites);
  const expansion = new MemoryExpansion(store, vault, config.maxBytes);
  const prospective = new ProspectiveMemory(
    store,
    lifecycle,
    retrievalProvider,
    config.enableWrites,
  );
  const autoSync = new AutoSyncCoordinator(store, service, config.autoSyncStaleSeconds);
  async function syncWarnings(syncIfStale?: boolean): Promise<string[]> {
    if (syncIfStale === false) return [];
    const result = await autoSync.ensureFresh({
      force: syncIfStale === true && config.autoSyncStaleSeconds === 0,
    });
    return result.reason === 'degraded' ? [result.error] : [];
  }
  const memory: MemoryTools = {
    bootstrap: async (input) => {
      const warnings = await syncWarnings(input.sync_if_stale);
      const result = ranking.bootstrap(
        input,
        input.context_query ? await prospective.prepare(input) : undefined,
      );
      if (!warnings.length) return result;
      return { ...result, warnings: [...result.warnings, ...warnings] };
    },
    recall: async (input) =>
      ranking.recall(input, input.context_query ? await prospective.prepare(input) : undefined),
    expand: expansion.expand.bind(expansion),
    armTrigger: prospective.arm.bind(prospective),
    remember: lifecycle.remember.bind(lifecycle),
    supersede: lifecycle.supersede.bind(lifecycle),
    consolidateMemories: reflection.consolidateMemories.bind(reflection),
  };
  const contextSource = {
    bootstrapEntries: ranking.bootstrapEntries.bind(ranking),
    selectContext: ranking.selectContext.bind(ranking),
    recall: ranking.recall.bind(ranking),
    reinforce: ranking.reinforce.bind(ranking),
    prepareAlerts: prospective.prepare.bind(prospective),
  };
  const mcpFactory = () =>
    createMcpServer(service, config.enableWrites, memory, {
      toolset: config.toolset,
      compileContext: async (input) =>
        compileContextBrief({ ...contextSource, warnings: await syncWarnings() }, input),
    });
  process.once('exit', () => {
    try {
      ranking.flush();
    } finally {
      store.close();
    }
  });
  const scheduler = new SyncScheduler({
    jobs: store.jobs,
    recoverWriteRepairs: () => store.jobs.recoverWriteRepairs(),
    dataSources: () => store.dataSources(),
    runJob: (job) =>
      runSyncJob(
        service.syncEngine,
        job,
        (id, claim) => assets.mirrorJob(id, claim),
        (id, claim) => analysis.analyzeJob(id, claim),
        (id, claim) => embeddings.embedJob(id, claim),
      ),
    analysisCapabilities: provider.capabilities,
    embeddingEnabled: () => embeddings.isActive(),
    intervalSeconds: config.intervalSeconds,
    onError: report,
  });
  let http: Server | undefined;
  let daemon: Awaited<ReturnType<typeof startHttpDaemon>> | undefined;
  let stdio: StdioServerHandle | undefined;
  let stopReflection: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      const listenerClosed = http?.listening
        ? new Promise<void>((resolve, reject) =>
            http!.close((err) => (err ? reject(err) : resolve())),
          )
        : undefined;
      try {
        await Promise.all([
          listenerClosed,
          daemon?.close(),
          scheduler.stop(),
          stdio?.close(),
          stopReflection?.(),
        ]);
      } finally {
        ranking.flush();
      }
    })());
  }
  const shutdown = () => {
    void close().catch((error: unknown) => {
      report(error);
      process.exitCode = 1;
    });
  };

  try {
    const webhook =
      config.webhookSecret || config.verificationFile
        ? createWebhookHandler({
            jobs: store.jobs,
            dataSourceIds: [config.dataSourceId, ...config.extraDataSourceIds],
            sourceForPage: (id) => store.pageFingerprint(id)?.data_source_id ?? null,
            onJobsQueued: () => scheduler.wake(),
            ...(config.webhookSecret ? { secret: config.webhookSecret } : {}),
            ...(config.verificationFile
              ? { onVerificationToken: verificationTokenFile(config.verificationFile) }
              : {}),
          })
        : undefined;
    if (config.transport === 'http') {
      daemon = await startHttpDaemon(config, {
        mcpFactory,
        memory,
        enableMemoryWrites: config.enableWrites,
        ...(config.enableWrites
          ? { capture: (input) => service.createPage(input, { origin: 'capture' }) }
          : {}),
        ...(webhook ? { webhook } : {}),
      });
    } else if (config.webhookPort && webhook) {
      http = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, webhook);
      http.listen(config.webhookPort, '127.0.0.1');
      await once(http, 'listening');
    }
    if (daemon || http || config.intervalSeconds > 0) scheduler.start();
    if (!daemon && !standalone) {
      stdio = serveStdio(mcpFactory);
      process.stdin.once('end', shutdown);
    }
    stopReflection = scheduleReflection(
      config.consolidationIntervalSeconds,
      () => reflection.runScheduled(),
      report,
    );
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    await close();
    throw error;
  }
}
