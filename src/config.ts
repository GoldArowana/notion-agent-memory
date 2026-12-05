import { resolve } from 'node:path';
import { loadAssetConfig } from './assets/config.js';
import { loadAiConfig } from './ai/provider-http.js';
import { loadEmbeddingConfig } from './ai/embeddings.js';
import { loadHttpConfig } from './transports/http-config.js';
import { loadMemoryRankingConfig } from './search/memory-ranking.js';
import { loadCacheConfig, readId } from './cache-config.js';

export { loadCacheConfig };

export type Toolset = 'full' | 'memory' | 'minimal';

function readToolset(value: string | undefined): Toolset {
  const toolset = value?.trim() || 'full';
  if (toolset === 'full' || toolset === 'memory' || toolset === 'minimal') return toolset;
  throw new Error('KB_TOOLSET must be full, memory or minimal');
}

function integerSetting(name: string, value: string | undefined, min: number, max: number) {
  if (!value?.trim()) return undefined;
  const number = Number(value.trim());
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(number) || number < min || number > max)
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max);
  return number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const token = env.NOTION_TOKEN?.trim();
  if (!token) throw new Error('NOTION_TOKEN is required');
  const cache = loadCacheConfig(env);
  const enableWrites = flag(env, 'KB_ENABLE_WRITES');
  const autoEnrichNotion = flag(env, 'KB_AUTO_ENRICH_NOTION');
  const consolidationIntervalSeconds =
    integerSetting(
      'KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS',
      env.KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS,
      0,
      2147483,
    ) ?? 0;
  if (consolidationIntervalSeconds && !enableWrites)
    throw new Error('Scheduled memory consolidation requires KB_ENABLE_WRITES=true');
  const webhookPort = integerSetting('KB_WEBHOOK_PORT', env.KB_WEBHOOK_PORT, 1, 65535);
  const intervalSeconds =
    integerSetting(
      'KB_BACKGROUND_SYNC_INTERVAL_SECONDS',
      env.KB_BACKGROUND_SYNC_INTERVAL_SECONDS,
      0,
      2147483,
    ) ?? 0;
  const webhookSecret = env.NOTION_WEBHOOK_SECRET?.trim();
  const verificationFile = env.KB_WEBHOOK_VERIFICATION_FILE?.trim();
  const transport = loadHttpConfig(env);
  if (transport.transport === 'stdio' && webhookPort && !webhookSecret && !verificationFile)
    throw new Error(
      'KB_WEBHOOK_PORT requires NOTION_WEBHOOK_SECRET or KB_WEBHOOK_VERIFICATION_FILE for initial verification',
    );
  return {
    ...transport,
    token,
    ...cache,
    ...(env.NOTION_ROOT_ID?.trim() ? { rootId: readId('NOTION_ROOT_ID', env.NOTION_ROOT_ID) } : {}),
    ...loadAssetConfig(env, cache.cachePath),
    ai: loadAiConfig(env),
    embeddings: loadEmbeddingConfig(env),
    memoryRanking: loadMemoryRankingConfig(env),
    toolset: readToolset(env.KB_TOOLSET),
    autoSyncStaleSeconds:
      integerSetting('KB_AUTO_SYNC_STALE_SECONDS', env.KB_AUTO_SYNC_STALE_SECONDS, 0, 86400) ?? 0,
    consolidationIntervalSeconds,
    enableWrites,
    autoEnrichNotion,
    intervalSeconds,
    ...(webhookPort ? { webhookPort } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
    ...(verificationFile && !webhookSecret ? { verificationFile: resolve(verificationFile) } : {}),
  };
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim() || 'false';
  if (value !== 'true' && value !== 'false') throw new Error(name + ' must be true or false');
  return value === 'true';
}
