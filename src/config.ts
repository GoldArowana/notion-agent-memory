import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadAssetConfig } from './assets/config.js';
import { loadAiConfig } from './ai/provider.js';
import { loadEmbeddingConfig } from './ai/embeddings.js';
import { loadHttpConfig } from './transports/http-config.js';
import { loadMemoryRankingConfig } from './search/memory-ranking.js';
import { normalizeId } from './domain/types.js';

const roles = ['sources', 'notes', 'entities', 'general'] as const;
type SourceRole = (typeof roles)[number];

function readId(name: string, value: string | undefined) {
  if (!value?.trim()) throw new Error(name + ' is required');
  try {
    return normalizeId(value.trim());
  } catch {
    throw new Error(name + ' must be a Notion UUID');
  }
}

function extraSources(value: string | undefined, primary: string) {
  const registered = new Map<string, SourceRole>();
  for (const entry of value?.trim() ? value.split(',') : []) {
    const parts = entry.trim().split('=');
    const role = parts.length === 1 ? 'general' : parts[0]?.trim();
    if (parts.length > 2 || !roles.includes(role as SourceRole))
      throw new Error('KB_EXTRA_DATA_SOURCE_IDS contains an unknown source role');
    const id = readId('KB_EXTRA_DATA_SOURCE_IDS', parts.at(-1));
    if (id === primary) continue;
    if (registered.has(id) && registered.get(id) !== role)
      throw new Error('KB_EXTRA_DATA_SOURCE_IDS assigns conflicting roles to one source');
    registered.set(id, role as SourceRole);
  }
  return {
    extraDataSourceIds: [...registered.keys()],
    extraDataSourceRoles: Object.fromEntries(registered),
  };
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
  const dataSourceId = readId('NOTION_DATA_SOURCE_ID', env.NOTION_DATA_SOURCE_ID);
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
  const configuredPath = env.KB_CACHE_PATH?.trim();
  const cachePath = configuredPath
    ? resolve(configuredPath)
    : join(homedir(), '.notion-agent-memory', 'v2', 'knowledge.sqlite');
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
    dataSourceId,
    ...extraSources(env.KB_EXTRA_DATA_SOURCE_IDS, dataSourceId),
    ...(env.NOTION_ROOT_ID?.trim() ? { rootId: readId('NOTION_ROOT_ID', env.NOTION_ROOT_ID) } : {}),
    cachePath,
    ...loadAssetConfig(env, cachePath),
    ai: loadAiConfig(env),
    embeddings: loadEmbeddingConfig(env),
    memoryRanking: loadMemoryRankingConfig(env),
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
