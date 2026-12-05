import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCacheConfig } from '../cache-config.js';
import {
  formatClaudeHookJson,
  formatContextMarkdown,
  formatContextXml,
} from '../service/context-brief.js';
import { cliHome, loadCliEnv } from './env.js';
import { resolveScope } from './scope.js';

export interface ContextOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  syncTimeoutMs?: number;
}

const emptyContextNote =
  'No indexed Notion memories yet. Run notion-agent-memory sync to warm the cache.';

export async function runContext(argv: string[], options: ContextOptions = {}): Promise<string> {
  const { values } = parseArgs({
    args: argv,
    options: {
      scope: { type: 'string' },
      'auto-scope': { type: 'boolean' },
      cwd: { type: 'string' },
      query: { type: 'string' },
      'context-query': { type: 'string' },
      'max-tokens': { type: 'string', default: '2000' },
      'no-global': { type: 'boolean' },
      'sync-if-stale': { type: 'boolean' },
      format: { type: 'string', default: 'markdown' },
      'env-file': { type: 'string' },
    },
  });
  const format = values.format;
  if (!['markdown', 'json', 'xml', 'claude-hook'].includes(format))
    throw new Error('--format must be markdown, json, xml or claude-hook.');
  const maxTokens = Number(values['max-tokens']);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768)
    throw new Error('--max-tokens must be an integer from 1 to 32768.');
  const cwd = resolve(options.cwd ?? process.cwd(), values.cwd ?? '.');
  const scope = resolveScope(values.scope, !!values['auto-scope'], cwd);
  const { env } = loadCliEnv({ ...options, cwd, envFile: values['env-file'] });
  if (!env.NOTION_DATA_SOURCE_ID?.trim() && format === 'claude-hook')
    return formatClaudeHookJson(
      'Notion memory is unconfigured. Run notion-agent-memory init to connect it.',
    );
  const shouldSync = !!values['sync-if-stale'];
  const config = loadCacheConfig(env, cliHome(options));
  if (
    format === 'claude-hook' &&
    (!shouldSync || !env.NOTION_TOKEN?.trim()) &&
    !existsSync(config.cachePath)
  )
    return formatClaudeHookJson(emptyContextNote);
  const { compileFromCache } = await import('./context-cache.js');
  const { brief, empty } = await compileFromCache({
    config,
    env,
    shouldSync,
    options,
    input: {
      ...(scope !== undefined ? { scope } : {}),
      ...(values.query ? { query: values.query } : {}),
      ...(values['context-query'] ? { context_query: values['context-query'] } : {}),
      include_global_core: !values['no-global'],
      max_tokens: maxTokens,
    },
  });
  switch (format) {
    case 'json':
      return JSON.stringify(brief, null, 2);
    case 'claude-hook':
      return formatClaudeHookJson(empty ? [emptyContextNote, ...brief.warnings].join(' ') : brief);
    case 'xml':
      return formatContextXml(brief);
    default:
      return formatContextMarkdown(brief);
  }
}
