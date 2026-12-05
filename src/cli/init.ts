import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { normalizeId } from '../domain/types.js';
import { NotionApiClient } from '../notion/api-client.js';
import { validateSchema } from '../notion/block-mapper.js';
import { bootstrapApi, listNotion, type BootstrapRequest } from '../notion/bootstrap-api.js';
import { ensureLayout } from '../notion/bootstrap-layout.js';
import { KnowledgeService } from '../service/knowledge-service.js';
import { SqliteStore } from '../storage/sqlite-store.js';
import { defaultEnvFile, loadCliEnv, writePrivateEnvFile, type CliEnvOptions } from './env.js';
import { parseNotionId } from './notion-id.js';

interface InitOptions extends CliEnvOptions {
  fetch?: typeof fetch;
}

const settings = {
  token: { type: 'string' },
  root: { type: 'string' },
  database: { type: 'string' },
  'data-source': { type: 'string' },
  'env-file': { type: 'string' },
  'cache-path': { type: 'string' },
  writes: { type: 'string' },
  toolset: { type: 'string' },
  'auto-sync-seconds': { type: 'string' },
  'seed-profile': { type: 'boolean' },
  'no-sync': { type: 'boolean' },
  'non-interactive': { type: 'boolean' },
  json: { type: 'boolean' },
} as const;

function readFlags(args: string[]) {
  try {
    return parseArgs({ args: args[0] === '--' ? args.slice(1) : args, options: settings }).values;
  } catch {
    // A misplaced token can be reported as an unexpected positional argument.
    throw new Error('Invalid init arguments. Run notion-agent-memory help for usage.');
  }
}

async function prompt(flags: ReturnType<typeof readFlags>) {
  let hidden = false;
  const output = new Writable({
    write(chunk, _, done) {
      if (!hidden) process.stderr.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    if (!flags.token) {
      process.stderr.write('Notion integration token (hidden): ');
      hidden = true;
      try {
        flags.token = (await rl.question('')).trim();
      } finally {
        hidden = false;
        process.stderr.write('\n');
      }
    }
    if (!flags.root && !flags.database && !flags['data-source']) {
      const kind =
        (
          await rl.question(
            'Set up from a root page or existing database? [root/database] (root): ',
          )
        ).trim() || 'root';
      if (kind !== 'root' && kind !== 'database') throw new Error('Choose root or database.');
      flags[kind] = (
        await rl.question(kind === 'root' ? 'Root page URL or ID: ' : 'Database URL or ID: ')
      ).trim();
    }
    if (!flags['seed-profile'])
      flags['seed-profile'] = /^(?:y|yes)$/i.test(
        (await rl.question('Create three editable starter profile pages? [y/N]: ')).trim(),
      );
  } finally {
    rl.close();
  }
}

async function selectSource(
  request: BootstrapRequest,
  flags: ReturnType<typeof readFlags>,
): Promise<Record<string, string> & { NOTION_DATA_SOURCE_ID: string }> {
  if (flags.root) {
    const root = parseNotionId(flags.root);
    const page = await request('GET', 'pages/' + root);
    if (page.object !== 'page' || normalizeId(page.id) !== root || page.in_trash || page.archived)
      throw new Error('The root must be an active Notion page.');
    const children = await listNotion(request, 'blocks/' + root + '/children');
    const layout = await ensureLayout(request, root, children, true);
    return {
      NOTION_ROOT_ID: root,
      NOTION_DATA_SOURCE_ID: layout.primary.dataSourceId,
      KB_EXTRA_DATA_SOURCE_IDS:
        'sources=' + layout.media.dataSourceId + ',entities=' + layout.entities.dataSourceId,
    };
  }
  if (flags.database) {
    const id = parseNotionId(flags.database);
    const database = await request('GET', 'databases/' + id);
    const sources = database.data_sources;
    if (
      database.object !== 'database' ||
      normalizeId(database.id) !== id ||
      database.archived ||
      database.in_trash ||
      !Array.isArray(sources) ||
      !sources.length ||
      sources.some((source) => typeof source?.id !== 'string')
    )
      throw new Error('The database must contain an accessible data source.');
    if (sources.length > 1) {
      const choices = sources.map((source) => {
        const name =
          typeof source.name === 'string' && source.name.trim()
            ? source.name
            : 'Unnamed data source';
        return '  ' + normalizeId(source.id) + '  ' + JSON.stringify(name);
      });
      throw new Error(
        [
          'This database contains multiple data sources. Re-run init with --data-source <id>.',
          ...choices,
        ].join('\n'),
      );
    }
    return { NOTION_DATA_SOURCE_ID: normalizeId(sources[0].id) };
  }
  return { NOTION_DATA_SOURCE_ID: parseNotionId(flags['data-source']!) };
}

const profiles = [
  ['01-engineering-preferences.md', 'preference'],
  ['02-workstation-tooling.md', 'fact'],
  ['03-communication-style.md', 'preference'],
] as const;

async function seedProfiles(
  request: BootstrapRequest,
  service: KnowledgeService,
  sourceId: string,
  titleColumn: string,
) {
  const starters = await Promise.all(
    profiles.map(async ([filename, status]) => {
      const text = await readFile(
        new URL('../../templates/starter-memories/' + filename, import.meta.url),
        'utf8',
      );
      const match = /^# ([^\r\n]+)\r?\n([\s\S]+)$/.exec(text);
      if (!match) throw new Error('Invalid starter memory template.');
      return { title: match[1]!, markdown: match[2]!.trim(), status };
    }),
  );
  const pages = await listNotion(request, 'data_sources/' + sourceId + '/query', {
    filter: {
      or: starters.map(({ title }) => ({ property: titleColumn, title: { equals: title } })),
    },
  });
  const titles = new Set(
    pages
      .filter((p) => !p.archived && !p.in_trash)
      .map((p) =>
        p.properties?.[titleColumn]?.title
          ?.map(
            (span: { plain_text?: string; text?: { content: string } }) =>
              span.plain_text ?? span.text?.content ?? '',
          )
          .join(''),
      ),
  );
  const created: string[] = [];
  for (const { title, markdown, status } of starters) {
    if (titles.has(title)) continue;
    // Keep the same operation receipt across concurrent runs and retries after a lost response.
    const operation = createHash('sha256')
      .update('starter-profile:' + sourceId + ':' + title)
      .digest('hex')
      .slice(0, 32);
    await service.createPage(
      {
        operation_id: normalizeId(operation),
        title,
        markdown,
        memory_tier: 'core',
        scope: 'global',
        epistemic_status: status,
        importance: 0.9,
      },
      { origin: 'memory' },
    );
    created.push(title);
  }
  return created;
}

export async function runInit(args: string[], options: InitOptions = {}): Promise<string> {
  const flags = readFlags(args);
  const cwd = options.cwd ?? process.cwd();
  const envFile = resolve(cwd, flags['env-file'] ?? defaultEnvFile(options));
  const { env } = loadCliEnv({
    fallback:
      flags.root || flags.database || flags['data-source'] ? 'missing-token' : 'missing-config',
    ...options,
    ...(existsSync(envFile) ? { envFile } : flags['env-file'] ? { fallback: 'none' } : {}),
  });
  if (env.NOTION_TOKEN) flags.token ??= env.NOTION_TOKEN;
  if (![flags.root, flags.database, flags['data-source']].some(Boolean)) {
    if (env.NOTION_DATA_SOURCE_ID) flags['data-source'] = env.NOTION_DATA_SOURCE_ID;
    else if (env.NOTION_ROOT_ID) flags.root = env.NOTION_ROOT_ID;
  }
  if (!flags['non-interactive'] && process.stdin.isTTY && process.stderr.isTTY) await prompt(flags);
  const token = flags.token?.trim();
  if (!token) throw new Error('Provide --token or set NOTION_TOKEN to your integration token.');
  if ([flags.root, flags.database, flags['data-source']].filter(Boolean).length !== 1)
    throw new Error('Choose one of --root, --database, or --data-source.');
  const writes = flags.writes ?? (env.KB_ENABLE_WRITES || 'true');
  const toolset = flags.toolset ?? (env.KB_TOOLSET || 'memory');
  const seconds = flags['auto-sync-seconds'] ?? (env.KB_AUTO_SYNC_STALE_SECONDS || '300');
  if (!['true', 'false'].includes(writes)) throw new Error('--writes must be true or false.');
  if (!['full', 'memory', 'minimal'].includes(toolset))
    throw new Error('--toolset must be full, memory or minimal.');
  if (!/^\d+$/.test(seconds) || Number(seconds) > 86400)
    throw new Error('--auto-sync-seconds must be an integer between 0 and 86400.');
  const transport = options.fetch ? { fetch: options.fetch } : {};
  const request = bootstrapApi(token, transport);
  try {
    const selected = await selectSource(request, flags);
    const id = selected.NOTION_DATA_SOURCE_ID;
    if (!flags.root) {
      const sameSource =
        !!env.NOTION_DATA_SOURCE_ID && parseNotionId(env.NOTION_DATA_SOURCE_ID) === id;
      if (env.NOTION_ROOT_ID) selected.NOTION_ROOT_ID = sameSource ? env.NOTION_ROOT_ID : '';
      if (env.KB_EXTRA_DATA_SOURCE_IDS)
        selected.KB_EXTRA_DATA_SOURCE_IDS = sameSource ? env.KB_EXTRA_DATA_SOURCE_IDS : '';
    }
    const ds = await request('GET', 'data_sources/' + id);
    if (ds.object !== 'data_source' || ds.archived || ds.in_trash || normalizeId(ds.id) !== id)
      throw new Error('Expected an active Notion data source.');
    const schema = validateSchema(ds);
    if (
      flags['seed-profile'] &&
      !(
        schema.scope &&
        schema.memory?.memory_tier &&
        schema.memory.importance &&
        schema.memory.epistemic_status
      )
    )
      throw new Error(
        'Starter profiles require Scope, Tier, Importance and Status columns. Use --root to provision the Memories schema.',
      );
    const settings = {
      ...selected,
      NOTION_TOKEN: token,
      KB_TOOLSET: toolset,
      KB_ENABLE_WRITES: writes,
      KB_AUTO_SYNC_STALE_SECONDS: seconds,
      KB_CACHE_PATH: resolve(cwd, flags['cache-path'] ?? env.KB_CACHE_PATH!),
    };
    const config = loadConfig({ ...env, ...settings });
    let seeded: string[] = [];
    let synced = false;
    if (existsSync(config.cachePath) || flags['seed-profile'] || !flags['no-sync']) {
      const store = new SqliteStore(config.cachePath, {
        mirrorExternalMedia: config.mirrorExternalMedia,
      });
      try {
        store.selectSources(id, config.extraDataSourceIds);
        if (flags['seed-profile'] || !flags['no-sync']) {
          const api = new NotionApiClient({ ...config, ...transport });
          const service = new KnowledgeService(store, api, {
            dataSourceId: id,
            extraDataSourceIds: config.extraDataSourceIds,
            extraDataSourceRoles: config.extraDataSourceRoles,
            ...(config.rootId ? { rootId: config.rootId } : {}),
            enableWrites: !!flags['seed-profile'],
          });
          if (flags['seed-profile'])
            seeded = await seedProfiles(request, service, id, schema.title);
          if (!flags['no-sync']) {
            const sync = await service.sync({ mode: 'full' });
            if (sync.pagesDeferred)
              throw new Error(
                'Some Notion pages changed during the initial sync. Retry init after edits settle.',
              );
            synced = true;
          }
        }
      } finally {
        store.close();
      }
    }
    await writePrivateEnvFile(envFile, settings);
    const summary = {
      env_file: envFile,
      data_source_id: id,
      cache_path: config.cachePath,
      toolset,
      writes: config.enableWrites,
      seeded,
      synced,
    };
    return flags.json
      ? JSON.stringify(summary)
      : [
          'Configured Notion memory in ' + envFile,
          'Memories data source: ' + id,
          'Starter pages created: ' + seeded.length,
          synced ? 'Local cache synced.' : 'Initial sync skipped.',
          'Connect Claude Code with notion-agent-memory connect claude-code --apply --env-file "' +
            envFile +
            '".',
        ].join('\n');
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message.replaceAll(token, '[redacted]')
        : 'Notion setup failed.';
    if (message.includes('Cache is bound to a different Notion data source'))
      throw new Error(message + ' Use --cache-path to choose a new SQLite file.');
    if (/HTTP 40[134]/.test(message))
      throw new Error(
        message +
          '. Verify your integration token and share the page or database via Share -> Connections -> your integration.',
      );
    throw new Error(message);
  }
}
