import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeId } from './domain/types.js';

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const token = env.NOTION_TOKEN?.trim();
  if (!token) throw new Error('NOTION_TOKEN is required');

  function readId(name: 'NOTION_DATA_SOURCE_ID' | 'NOTION_ROOT_ID'): string {
    const value = env[name]?.trim();
    if (!value) throw new Error(name + ' is required');
    try {
      return normalizeId(value);
    } catch {
      throw new Error(name + ' must be a Notion UUID');
    }
  }

  const writes = env.KB_ENABLE_WRITES?.trim() || 'false';
  if (writes !== 'true' && writes !== 'false') {
    throw new Error('KB_ENABLE_WRITES must be true or false');
  }
  const configuredPath = env.KB_CACHE_PATH?.trim();
  return {
    token,
    dataSourceId: readId('NOTION_DATA_SOURCE_ID'),
    ...(env.NOTION_ROOT_ID?.trim() ? { rootId: readId('NOTION_ROOT_ID') } : {}),
    cachePath: configuredPath
      ? resolve(configuredPath)
      : join(homedir(), '.notion-agent-memory', 'v2', 'knowledge.sqlite'),
    enableWrites: writes === 'true',
  };
}
