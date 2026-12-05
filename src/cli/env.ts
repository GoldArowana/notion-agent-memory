import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

export interface CliEnvOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  envFile?: string | undefined;
  fallback?: 'missing-config' | 'missing-token' | 'none';
}

export function cliHome(options: CliEnvOptions = {}) {
  const env = options.env ?? process.env;
  return resolve(options.homeDir ?? (env.HOME || env.USERPROFILE || homedir()));
}

export function defaultEnvFile(options: CliEnvOptions = {}) {
  return join(cliHome(options), '.notion-agent-memory', '.env');
}

export function readEnvFile(path: string) {
  return parseEnv(readFileSync(path, 'utf8'));
}

/** Prefer project credentials only when the file supplies the required settings. */
export function discoverEnvFile(options: CliEnvOptions = {}) {
  const local = resolve(options.cwd ?? process.cwd(), '.env');
  if (existsSync(local)) {
    const settings = readEnvFile(local);
    if (
      settings.NOTION_TOKEN?.trim() &&
      (options.fallback === 'missing-token' || settings.NOTION_DATA_SOURCE_ID?.trim())
    )
      return local;
  }
  const user = defaultEnvFile(options);
  return existsSync(user) ? user : undefined;
}

export function loadCliEnv(options: CliEnvOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const ambient = options.env ?? process.env;
  const needsFile =
    !ambient.NOTION_TOKEN?.trim() ||
    (options.fallback !== 'missing-token' && !ambient.NOTION_DATA_SOURCE_ID?.trim());
  const envFile =
    options.envFile !== undefined
      ? resolve(cwd, options.envFile)
      : needsFile && options.fallback !== 'none'
        ? discoverEnvFile(options)
        : undefined;
  const env = { ...ambient };
  if (envFile !== undefined) {
    if (!existsSync(envFile)) throw new Error('Environment file does not exist: ' + envFile);
    for (const [key, value] of Object.entries(readEnvFile(envFile)))
      if (options.envFile !== undefined || !env[key]?.trim()) env[key] = value;
  }
  env.KB_CACHE_PATH = env.KB_CACHE_PATH?.trim()
    ? resolve(cwd, env.KB_CACHE_PATH.trim())
    : join(cliHome(options), '.notion-agent-memory', 'v2', 'knowledge.sqlite');
  return { env, envFile };
}

function dotenvValue(value: string) {
  if (/[\r\n\0]/u.test(value)) throw new Error('Expected a single-line environment value.');
  if (/^[\w./:=+-]*$/u.test(value)) return value;
  for (const quote of ["'", '"', '`']) {
    if (value.includes(quote)) continue;
    const encoded = quote + value + quote;
    if (parseEnv('KEY=' + encoded).KEY === value) return encoded;
  }
  if (parseEnv('KEY=' + value).KEY === value) return value;
  throw new Error('Environment value cannot be represented safely in a Node .env file.');
}

export async function writePrivateEnvFile(path: string, values: Record<string, string>) {
  const assignments = new Map<string, string>();
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][\w]*$/.test(name)) throw new Error('Invalid environment variable name.');
    assignments.set(name, dotenvValue(value));
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { publishEnvFile } = await import('./private-env-file.js');
  return publishEnvFile(path, (bytes) => {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let result = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    // Consume complete logical assignments, including quoted multiline values. Text inside
    // such a value may itself resemble a setting. Keep every unrelated byte as written.
    const line =
      /(?:[ \t]*(?:#[^\r\n]*)?|([ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*)(?:'[^']*'|"[^"]*"|`[^`]*`|(?:[^ \t\r\n#"'`][^\r\n#]*?)?)([ \t]*(?:#[^\r\n]*)?))(\r\n|\r|\n|$)/y;
    line.lastIndex = result.length;
    const missing = new Map(assignments);
    while (line.lastIndex < text.length) {
      const match = line.exec(text);
      if (!match || !match[0]) throw new Error('Unsupported assignment in the existing .env file.');
      const name = match[2];
      if (name && assignments.has(name)) {
        result += match[1] + assignments.get(name)! + match[3] + match[4];
        missing.delete(name);
      } else result += match[0];
    }
    const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
    for (const [name, encoded] of missing) {
      if (result && !/[\r\n]$/.test(result)) result += newline;
      result += name + '=' + encoded + newline;
    }
    return Buffer.from(result);
  });
}
