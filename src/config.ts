import { resolve, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { idSchema, MemoryError, digest, normalizedId } from './domain/model.js';
export interface Config {
  writerCommand?: string[] | undefined;
  writerAuthorityId?: string | undefined;
  token: string | undefined;
  rootId: string | undefined;
  dataSourceId: string | undefined;
  cachePath: string;
  ttlMs: number;
  writes: boolean;
  binding: string;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.NOTION_TOKEN;
  const root = env.NOTION_ROOT_ID;
  const ds = env.NOTION_DATA_SOURCE_ID;
  const count = [token, root, ds].filter(Boolean).length;
  if (count !== 0 && count !== 3)
    throw new MemoryError(
      'CONFIG',
      'Set NOTION_TOKEN, NOTION_ROOT_ID and NOTION_DATA_SOURCE_ID together.',
    );
  if (token && (token.length < 10 || /\s/.test(token)))
    throw new MemoryError('CONFIG', 'NOTION_TOKEN has an invalid format.');
  for (const value of [root, ds])
    if (value && !idSchema.safeParse(value).success)
      throw new MemoryError('CONFIG', 'Notion identifiers must be UUIDs, not URLs.');
  const ttl = Number(env.MEMORY_TTL_SECONDS ?? '600');
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600)
    throw new MemoryError('CONFIG', 'MEMORY_TTL_SECONDS must be an integer between 1 and 3600.');
  if (
    env.MEMORY_ENABLE_WRITES !== undefined &&
    !['true', 'false'].includes(env.MEMORY_ENABLE_WRITES)
  )
    throw new MemoryError('CONFIG', 'MEMORY_ENABLE_WRITES must be true or false.');
  if (env.MEMORY_TRANSPORT && env.MEMORY_TRANSPORT !== 'stdio')
    throw new MemoryError('CONFIG', 'Only local stdio is supported; HTTP is not enabled.');
  const cachePath =
    env.MEMORY_CACHE_PATH ??
    join(homedir(), '.local', 'share', 'notion-memory-mcp', 'cache.sqlite');
  if (!isAbsolute(cachePath))
    throw new MemoryError('CONFIG', 'MEMORY_CACHE_PATH must be an absolute file path.');
  let writerCommand: string[] | undefined;
  if (env.MEMORY_WRITER_COMMAND) {
    try {
      writerCommand = JSON.parse(env.MEMORY_WRITER_COMMAND);
    } catch {
      throw new MemoryError('CONFIG', 'MEMORY_WRITER_COMMAND must be a JSON argv array.');
    }
    if (
      !Array.isArray(writerCommand) ||
      !writerCommand.length ||
      writerCommand.length > 32 ||
      writerCommand.some(
        (arg) => typeof arg !== 'string' || !arg.length || arg.length > 2048 || arg.includes('\0'),
      ) ||
      !isAbsolute(writerCommand[0]!)
    )
      throw new MemoryError(
        'CONFIG',
        'Writer command must be a bounded argv with an absolute executable.',
      );
  }
  const writerAuthorityId = env.MEMORY_WRITER_AUTHORITY_ID;
  if (
    (writerAuthorityId && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(writerAuthorityId)) ||
    (writerCommand && !writerAuthorityId)
  )
    throw new MemoryError('CONFIG', 'Writer authority requires a stable explicit authority ID.');
  return {
    writerCommand,
    writerAuthorityId,
    token,
    rootId: root,
    dataSourceId: ds,
    cachePath: resolve(cachePath),
    ttlMs: ttl * 1000,
    writes: env.MEMORY_ENABLE_WRITES === 'true',
    binding: digest({
      root: root ? normalizedId(root) : null,
      ds: ds ? normalizedId(ds) : null,
      credential: token ? digest(token) : null,
    }),
  };
}
