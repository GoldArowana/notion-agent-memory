import { publishEnvFile } from '#runtime/cli/private-env-file';
import { loadConfig } from '#runtime/config';

const names = ['NOTION_DATA_SOURCE_ID', 'KB_EXTRA_DATA_SOURCE_IDS'] as const;
export type BootstrapEnv = Record<(typeof names)[number], string>;

function updated(prior: Buffer, ids: BootstrapEnv) {
  const bom = prior.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\ufeff' : '';
  const text = new TextDecoder('utf-8', { fatal: true }).decode(prior);
  if (text.includes('\0')) throw new Error('Expected a UTF-8 text environment file');
  const seen = new Set<string>();
  let result = text.replace(/[^\r\n]+/g, (line) => {
    if (/^\s*(?:#|$)/.test(line)) return line;
    // Preserve the assignment prefix, value quotes and trailing comment.
    const m =
      /^([ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*)(?:(["'`]).*?\3|[^"'`#]*?)([ \t]*(?:#.*)?)$/.exec(
        line,
      );
    if (!m) throw new Error('Unsupported or multiline .env assignment. Use single-line values.');
    const key = names.find((k) => k === m[2]);
    if (!key) return line;
    seen.add(key);
    const quote = m[3] ?? '';
    return m[1] + quote + ids[key] + quote + m[4];
  });
  const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  for (const name of names) {
    if (seen.has(name)) continue;
    if (result && !/[\r\n]$/.test(result)) result += newline;
    result += name + '=' + ids[name] + newline;
  }
  return Buffer.from(bom + result);
}

export async function writeBootstrapEnv(
  path: string,
  ids: BootstrapEnv,
): Promise<{ changed: boolean }> {
  if (names.some((k) => typeof ids[k] !== 'string' || /[\r\n\0]/.test(ids[k])))
    throw new Error('Invalid bootstrap data source assignment');
  loadConfig({ NOTION_TOKEN: 'validation-only', ...ids });
  return publishEnvFile(path, (bytes) => updated(bytes, ids), true);
}
