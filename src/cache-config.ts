import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeId } from './domain/types.js';

const roles = ['sources', 'notes', 'entities', 'general'] as const;
type SourceRole = (typeof roles)[number];

export function readId(name: string, value: string | undefined) {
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

export function loadCacheConfig(env: NodeJS.ProcessEnv, homeDir = homedir()) {
  const dataSourceId = readId('NOTION_DATA_SOURCE_ID', env.NOTION_DATA_SOURCE_ID);
  const configuredPath = env.KB_CACHE_PATH?.trim();
  return {
    dataSourceId,
    ...extraSources(env.KB_EXTRA_DATA_SOURCE_IDS, dataSourceId),
    cachePath: configuredPath
      ? resolve(configuredPath)
      : join(homeDir, '.notion-agent-memory', 'v2', 'knowledge.sqlite'),
  };
}
