// SQLite's built-in JSON5 reader validates the document and decodes escaped keys.
// Token offsets let us edit the original source without reserializing user settings.
import type { DatabaseSync } from 'node:sqlite';

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson5(db: DatabaseSync, source: string): unknown {
  try {
    const row = db.prepare('SELECT json(?) AS canonical').get(source.replace(/^\uFEFF/, ''));
    return JSON.parse(row!.canonical as string);
  } catch {
    throw new Error('Expected valid JSON5 in the OpenClaw configuration');
  }
}

function withJson5<T>(fn: (db: DatabaseSync) => T): T {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function hasOpenClawServer(source: string, name: string) {
  return withJson5((db) => {
    const root = readJson5(db, source);
    return (
      object(root) && object(root.mcp) && object(root.mcp.servers) && object(root.mcp.servers[name])
    );
  });
}

type Token = { raw: string; start: number; end: number };
function tokensFor(source: string) {
  const pattern =
    /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[{}\[\],:]|[^\s{}\[\],:/'"]+/gy;
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < source.length) {
    const match = pattern.exec(source);
    if (!match) throw new Error('Could not locate the OpenClaw configuration fields');
    const raw = match[0];
    offset = pattern.lastIndex;
    if (!/^\s|^\//.test(raw)) tokens.push({ raw, start: match.index, end: offset });
  }
  return tokens;
}

interface Member {
  key: string;
  keyIndex: number;
  first: number;
  last: number;
  comma?: Token;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

// A replacement changes only syntax tokens. Preserve comments from an old value,
// including commented argument lists and old endpoint metadata.
function replaceTokens(
  source: string,
  tokens: Token[],
  first: number,
  last: number,
  text: string,
): Edit {
  const gaps = tokens
    .slice(first, last)
    .map((t, n) => source.slice(t.end, tokens[first + n + 1]!.start))
    .join('');
  return {
    start: tokens[first]!.start,
    end: tokens[last]!.end,
    text: text + (/\/\/|\/\*/.test(gaps) ? gaps : ''),
  };
}

function members(tokens: Token[], at: number, db: DatabaseSync) {
  if (tokens[at]?.raw !== '{')
    throw new Error('Expected an object in the OpenClaw MCP configuration');
  const result: Member[] = [];
  const decodeKey = db.prepare('SELECT key FROM json_each(?)');
  for (let i = at + 1; tokens[i]!.raw !== '}';) {
    const keyIndex = i;
    const key = decodeKey.get('{' + tokens[i]!.raw + ':null}')!.key as string;
    const first = i + 2;
    i = first;
    let depth = 0;
    do {
      const raw = tokens[i++]!.raw;
      if (raw === '{' || raw === '[') depth++;
      if (raw === '}' || raw === ']') depth--;
    } while (depth > 0);
    const last = i - 1;
    const comma = tokens[i]!.raw === ',' ? tokens[i++]! : undefined;
    result.push({ key, keyIndex, first, last, ...(comma && { comma }) });
  }
  return result;
}

export function mergeOpenClawServer(
  source: string | undefined,
  name: string,
  server: { command: string; args: string[] },
) {
  if (source === undefined)
    return JSON.stringify({ mcp: { servers: { [name]: server } } }, null, 2) + '\n';
  return withJson5((db) => {
    const document = readJson5(db, source);
    if (!object(document)) throw new Error('Expected an object at the OpenClaw config root');
    const tokens = tokensFor(source);
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const edits: Edit[] = [];
    const insert = (at: number, fields: JsonObject, hasMembers: boolean) => {
      const brace = tokens[at]!;
      const indent =
        source
          .slice(source.lastIndexOf('\n', brace.start - 1) + 1, brace.start)
          .match(/^[\t ]*/)?.[0] ?? '';
      const entries = Object.entries(fields).map(
        ([key, value]) => JSON.stringify(key) + ': ' + JSON.stringify(value),
      );
      if (entries.length === 0) return;
      const childIndent = indent + '  ';
      const text =
        eol +
        childIndent +
        entries.join(',' + eol + childIndent) +
        (hasMembers ? ',' : '') +
        (/^[\t ]*(?:\r?\n)/.test(source.slice(brace.end)) ? '' : eol + indent);
      edits.push({ start: brace.end, end: brace.end, text });
    };
    let at = 0;
    let node = document;
    const path = ['mcp', 'servers', name];
    for (let i = 0; i < path.length; i++) {
      const key = path[i]!;
      const fields = members(tokens, at, db);
      const matching = fields.filter((field) => field.key === key);
      if (matching.length > 1) throw new Error('Ambiguous duplicate OpenClaw MCP config key');
      if (!matching.length) {
        let branch: JsonObject = server;
        for (const field of path.slice(i + 1).reverse()) branch = { [field]: branch };
        insert(at, { [key]: branch }, fields.length > 0);
        break;
      }
      at = matching[0]!.first;
      const value = node[key];
      if (!object(value)) throw new Error('Expected an object at OpenClaw MCP field ' + key);
      node = value;
      if (i !== path.length - 1) continue;
      const fieldsToSet: JsonObject = { ...server };
      const current = members(tokens, at, db);
      const remoteOnly = new Set([
        'url',
        'serverUrl',
        'httpUrl',
        'headers',
        'oauth',
        'auth',
        'sslVerify',
        'clientCert',
        'clientKey',
      ]);
      const retained = current.filter((field) => !remoteOnly.has(field.key));
      for (const field of current) {
        if (remoteOnly.has(field.key)) {
          edits.push(replaceTokens(source, tokens, field.keyIndex, field.last, ''));
          if (field.comma) edits.push({ ...field.comma, text: '' });
        } else if (Object.hasOwn(server, field.key) || ['transport', 'type'].includes(field.key)) {
          const value = Object.hasOwn(server, field.key) ? fieldsToSet[field.key] : 'stdio';
          if (value === undefined) throw new Error('Ambiguous duplicate OpenClaw server field');
          delete fieldsToSet[field.key];
          if (JSON.stringify(node[field.key]) !== JSON.stringify(value)) {
            edits.push(
              replaceTokens(source, tokens, field.first, field.last, JSON.stringify(value)),
            );
          }
        }
      }
      const final = retained.at(-1);
      if (final?.comma && !current.at(-1)?.comma) edits.push({ ...final.comma, text: '' });
      insert(at, fieldsToSet, retained.length > 0);
    }
    if (!edits.length) return source;
    const pieces: string[] = [];
    let offset = 0;
    for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
      pieces.push(source.slice(offset, edit.start), edit.text);
      offset = edit.end;
    }
    const output = pieces.join('') + source.slice(offset);
    // Validate the final syntax before the caller backs up or replaces the config.
    readJson5(db, output);
    return output;
  });
}
