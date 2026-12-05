// Group physical lines into complete TOML statements. Quoted strings can contain
// brackets, comments and literal newlines that look like new settings or tables.
function* statements(source: string) {
  let multiline = '';
  let depth = 0;
  let start = 0;
  let offset = 0;
  let comments = '';
  for (const line of source.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    let quote = '';
    let comment = line.length;
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (multiline) {
        if (c === '\\' && multiline === '"""') i++;
        else if (line.startsWith(multiline, i)) {
          // TOML permits up to two literal quotes before the closing delimiter.
          while (line[i + 1] === c) i++;
          multiline = '';
        }
      } else if (quote) {
        if (c === '\\' && quote === '"') i++;
        else if (c === quote) quote = '';
      } else if (c === '#') {
        comment = i;
        break;
      } else if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) {
          multiline = c.repeat(3);
          i += 2;
        } else quote = c;
      } else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
    if (quote || depth < 0) throw new Error('Unbalanced TOML string or brackets');
    const next = offset + line.length;
    if (!multiline && depth === 0) {
      const end = offset + line.slice(0, comment).trimEnd().length;
      yield { start, end, next, comments };
      start = next;
      comments = '';
    } else if (comment < line.length) {
      // Keep comments embedded in an old argument array as standalone comments
      // when the array value is replaced. The closing line's comment stays put.
      comments += line.match(/^[ \t]*/)![0] + line.slice(comment);
    }
    offset = next;
  }
  if (multiline || depth !== 0) throw new Error('Unbalanced TOML string or brackets');
}

type Key = 'command' | 'args';
interface Field {
  key: Key;
  start: number;
  valueStart: number;
  end: number;
  comments: string;
}

// Read a dotted key without splitting dots inside quoted key components.
function dottedKey(text: string) {
  const parts: string[] = [];
  const token = /(?:^\uFEFF)?[ \t]*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([\w-]+))[ \t]*/y;
  let end = 0;
  for (;;) {
    token.lastIndex = end;
    const match = token.exec(text);
    if (!match) break;
    const name = match[1]?.replace(
      /\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|x([\da-fA-F]{2})|.)/g,
      (escaped, short, long, byte) => {
        const code = parseInt(short ?? long ?? byte, 16);
        // All managed keys are ASCII. Keep other escape sequences distinct.
        return code <= 127 ? String.fromCharCode(code) : escaped;
      },
    );
    parts.push(name ?? match[2] ?? match[3]!);
    end = token.lastIndex;
    if (text[end] !== '.') break;
    end++;
  }
  return { parts, end };
}

function codexTable(source: string) {
  let table: { insertAt: number; fields: Field[] } | undefined;
  let atRoot = true;
  let atServerMap = false;
  let atTarget = false;
  for (const { start, end, next, comments } of statements(source)) {
    const text = source.slice(start, end);
    if (/^\s*\[/.test(text)) {
      atRoot = false;
      const header = text.trimStart().slice(1);
      const { parts, end: keyEnd } = dottedKey(header);
      const serverHeader = header.slice(keyEnd) === ']' && parts[0] === 'mcp_servers';
      atServerMap = serverHeader && parts.length === 1;
      atTarget = serverHeader && parts.length === 2 && parts[1] === 'notion_agent_memory';
      if (atTarget) {
        if (table) throw new Error('Duplicate mcp_servers.notion_agent_memory tables');
        table = { insertAt: next, fields: [] };
      }
      continue;
    }
    const { parts, end: keyEnd } = dottedKey(text);
    const equals = /^=[ \t]*/.exec(text.slice(keyEnd));
    if (!equals) continue;
    if (
      (atRoot &&
        parts[0] === 'mcp_servers' &&
        (parts.length === 1 || parts[1] === 'notion_agent_memory')) ||
      (atServerMap && parts[0] === 'notion_agent_memory')
    ) {
      throw new Error(
        'Use a [mcp_servers.notion_agent_memory] table for this entry before running connect',
      );
    }
    const [key] = parts;
    if (atTarget && table && parts.length === 1 && (key === 'command' || key === 'args')) {
      if (table.fields.some((field) => field.key === key))
        throw new Error('Duplicate ' + key + ' in the Codex server table');
      table.fields.push({
        key,
        start,
        valueStart: start + keyEnd + equals[0].length,
        end,
        comments,
      });
    }
  }
  return table;
}

export function hasCodexServer(source: string) {
  return codexTable(source) !== undefined;
}

export function mergeCodexServer(
  source: string,
  server: { command: string; args: string[] },
): string {
  const table = codexTable(source);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const keys = ['command', 'args'] as const;
  const setting = (key: Key) => key + ' = ' + JSON.stringify(server[key]) + eol;
  if (!table) {
    const separator =
      source === '' || source.endsWith(eol + eol) ? '' : source.endsWith(eol) ? eol : eol + eol;
    return (
      source + separator + '[mcp_servers.notion_agent_memory]' + eol + keys.map(setting).join('')
    );
  }
  // Keep the original header and all bytes surrounding the managed values.
  let offset = table.insertAt;
  let output = source.slice(0, offset);
  const missing = keys.filter((key) => !table.fields.some((field) => field.key === key));
  if (missing.length) {
    if (!output.endsWith('\n')) output += eol;
    output += missing.map(setting).join('');
  }
  for (const field of table.fields) {
    output += source.slice(offset, field.start) + field.comments;
    output += source.slice(field.start, field.valueStart) + JSON.stringify(server[field.key]);
    offset = field.end;
  }
  return output + source.slice(offset);
}
