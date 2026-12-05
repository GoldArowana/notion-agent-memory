import { parseArgs } from 'node:util';
import { packageVersion } from '../version.js';

const help = `notion-agent-memory — Notion memory for AI harnesses

Usage
  notion-agent-memory [command] [options]

Get started
  demo                     Try the offline harness demo
  init                     Set up a Notion connection and warm the local cache
  connect <client>         Preview harness configuration. Use --apply to install
  doctor                   Check configuration, cache, Notion, and harness connections

Work with memory
  context                  Compile a scoped context brief from the local cache
  recall <query>           Search indexed memory with scores and citations
  remember <text>          Save a durable memory to Notion
  status                   Show index counts and sync progress
  sync                     Refresh the cache from Notion

Run the service
  serve                    Start the configured MCP transport
  --sync-worker            Run the standalone sync worker
  (no arguments)           Start MCP directly with the process environment

Examples
  notion-agent-memory demo
  notion-agent-memory init --root <notion-page-url> --seed-profile
  notion-agent-memory connect claude-code --project --apply
  notion-agent-memory context --auto-scope --format markdown
  notion-agent-memory recall "database decision" --auto-scope

Use <command> --help for options, or --version for the installed version.`;

const options = {
  serve:
    '[--env-file <path>] [--transport stdio|http] [--toolset full|memory|minimal] [--sync-worker]',
  demo: '',
  init: `[--root <url-or-id> | --database <url-or-id> | --data-source <id>]
  [--token <token>] [--env-file <path>] [--cache-path <path>] [--writes true|false]
  [--toolset memory|full|minimal] [--auto-sync-seconds <n>] [--seed-profile]
  [--no-sync] [--non-interactive] [--json]

To create a new custom env file: notion-agent-memory init -- --env-file <new-path>`,
  connect: `<client> [--apply | --dry-run] [--project] [--env-file <path>]
  [--toolset memory|full|minimal] [--with-hooks | --no-hooks] [--with-rules]

Clients: claude-code, codex, cursor, windsurf, claude-desktop, antigravity, openclaw, generic, all`,
  context: `[--scope <name> | --auto-scope] [--cwd <dir>] [--query <text>]
  [--context-query <text>] [--max-tokens <n>] [--no-global] [--sync-if-stale]
  [--format markdown|json|claude-hook|xml] [--env-file <path>]`,
  doctor: '[--env-file <path>] [--offline] [--json]',
  status: '[--env-file <path>] [--json]',
  sync: '[--mode incremental|full|tombstone_sweep] [--page <id>] [--env-file <path>] [--json]',
  remember: `<text> [--title <title>] [--scope <name> | --auto-scope]
  [--tier core|semantic|procedural|episodic] [--status fact|preference|hypothesis|episode]
  [--importance <0..1>] [--operation-id <uuid>] [--env-file <path>] [--json]`,
  recall: `<query> [--scope <name> | --auto-scope] [--as-of <iso>]
  [--detail l0|l1|l2|auto_budget] [--limit <n>] [--max-tokens <n>] [--history]
  [--env-file <path>] [--json]`,
};

function commandHelp(command: string) {
  if (!Object.hasOwn(options, command))
    throw new Error('Unknown command. Run notion-agent-memory --help for usage.');
  return (
    'Usage: notion-agent-memory ' +
    command +
    ' ' +
    options[command as keyof typeof options]
  ).trimEnd();
}

export async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (command === undefined || (command === '--sync-worker' && !args.length)) {
    const { runServer } = await import('../runtime/server-runtime.js');
    return runServer(command === '--sync-worker');
  }
  if (command === 'help' && args.length === 1) return console.log(commandHelp(args[0]!));
  if (['help', '--help', '-h'].includes(command) && !args.length) return console.log(help);
  if (['--version', '-v'].includes(command) && !args.length) return console.log(packageVersion);
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!))
    return console.log(commandHelp(command));
  switch (command) {
    case 'serve': {
      const { values } = parseArgs({
        args,
        options: {
          'env-file': { type: 'string' },
          'sync-worker': { type: 'boolean' },
          transport: { type: 'string' },
          toolset: { type: 'string' },
        },
      });
      const { loadCliEnv } = await import('./env.js');
      const { env } = loadCliEnv({ envFile: values['env-file'], fallback: 'missing-token' });
      if (values.transport !== undefined) {
        if (values.transport !== 'stdio' && values.transport !== 'http')
          throw new Error('--transport must be stdio or http');
        // A harness reusing a daemon profile shares its cache. The daemon owns its webhook listener.
        if (
          values.transport === 'stdio' &&
          env.KB_TRANSPORT?.trim() === 'http' &&
          !values['sync-worker']
        )
          delete env.KB_WEBHOOK_PORT;
        env.KB_TRANSPORT = values.transport;
      }
      if (values.toolset !== undefined) {
        if (!['full', 'memory', 'minimal'].includes(values.toolset))
          throw new Error('--toolset must be full, memory or minimal');
        env.KB_TOOLSET = values.toolset;
      }
      const { runServer } = await import('../runtime/server-runtime.js');
      return runServer(values['sync-worker'], env);
    }
    case 'demo':
      parseArgs({ args, options: {} });
      return (await import('./demo.js')).runDemo();
    case 'init':
      return console.log(await (await import('./init.js')).runInit(args));
    case 'connect':
      return console.log(await (await import('./connect.js')).runConnect(args));
    case 'context':
      return console.log(await (await import('./context.js')).runContext(args));
    case 'doctor':
    case 'status':
    case 'sync':
    case 'remember':
    case 'recall':
      return console.log(
        await (
          await import('./commands.js')
        ).runCommand(command, args, {
          onUnhealthy: () => {
            process.exitCode = 1;
          },
        }),
      );
    default:
      throw new Error('Unknown command or option. Run notion-agent-memory --help for usage.');
  }
}
