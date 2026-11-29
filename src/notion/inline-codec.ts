import { normalizeId, NOTION_ID_PATTERN } from '../domain/types.js';
import { normalizeSpans, type AstAnnotations, type AstMention, type AstSpan } from './ast.js';

interface Mark {
  open: string;
  close: string;
  annotations: AstAnnotations;
}

const bold = { open: '**', close: '**', annotations: { bold: true } };
const italic = { open: '_', close: '_', annotations: { italic: true } };
const wordItalic = { ...italic, open: '<em>', close: '</em>' };
const strike = { open: '~~', close: '~~', annotations: { strikethrough: true } };
const underline = { open: '<u>', close: '</u>', annotations: { underline: true } };
const code = { open: '<code>', close: '</code>', annotations: { code: true } };
const delimiters: Mark[] = [
  { open: '***', close: '***', annotations: { bold: true, italic: true } },
  { open: '___', close: '___', annotations: { bold: true, italic: true } },
  bold,
  { ...bold, open: '__', close: '__' },
  strike,
  underline,
  code,
  italic,
  wordItalic,
  { ...italic, open: '*', close: '*' },
];

function escapeText(text: string): string {
  return text.replace(/[\\`*_[\]<>~$]/g, '\\$&');
}

function colorMark(color: string): Mark {
  if (!/^[a-z_]+$/i.test(color)) throw new Error('Invalid Notion color annotation');
  return { open: '<span data-color="' + color + '">', close: '</span>', annotations: { color } };
}

function marks(span: AstSpan, neighboringWord: boolean): Mark[] {
  const style = span.annotations ?? {};
  const result: Mark[] = [];
  if (style.color && style.color !== 'default') result.push(colorMark(style.color));
  if (style.underline) result.push(underline);
  if (style.bold) result.push(bold);
  if (style.italic) result.push(neighboringWord ? wordItalic : italic);
  if (style.strikethrough) result.push(strike);
  if (style.code && span.type !== 'text') result.push(code);
  return result;
}

function codeSpan(text: string): string {
  let width = 1;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  const pad =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text))
      ? ' '
      : '';
  return fence + pad + text + pad + fence;
}

function destination(url: string): string {
  if (!/[\s()<>\\]/.test(url)) return '(' + url + ')';
  return '(<' + url.replace(/[<>\\]/g, '\\$&') + '>)';
}

function mentionUrl(mention: AstMention): string {
  if (mention.type === 'page') return 'notion://page/' + normalizeId(mention.pageId);
  const query = new URLSearchParams();
  if (mention.end !== undefined) query.set('end', mention.end);
  if (mention.time_zone !== undefined) query.set('time_zone', mention.time_zone);
  return (
    'notion://date/' +
    encodeURIComponent(mention.start) +
    (query.size ? '?' + query.toString() : '')
  );
}

function renderSpan(span: AstSpan): string {
  if (span.type === 'mention')
    return '@[' + escapeText(span.text) + ']' + destination(mentionUrl(span.mention));
  if (span.type === 'equation') {
    // Preserve LaTeX backslashes; only those directly before a dollar delimiter need quoting.
    const math = span.expression.replace(
      /(\\*)(\$|$)/g,
      (_, slashes: string, dollar: string) => slashes.repeat(2) + (dollar ? '\\$' : ''),
    );
    return '$' + math + '$';
  }
  const label = span.annotations?.code ? codeSpan(span.text) : escapeText(span.text);
  return span.href === undefined ? label : '[' + label + ']' + destination(span.href);
}

export function renderInline(spans: readonly AstSpan[]): string {
  let active: Mark[] = [];
  const parts: string[] = [];
  const normalized = normalizeSpans(spans);
  for (const [index, span] of normalized.entries()) {
    // Intraword underscores are literal Markdown. Use <em> for formatting inside a word.
    const prev = normalized[index - 1],
      following = normalized[index + 1];
    const neighboringWord =
      span.type === 'text' &&
      ((prev?.type === 'text' &&
        /[\p{L}\p{N}]$/u.test(prev.text) &&
        /^[\p{L}\p{N}]/u.test(span.text)) ||
        (following?.type === 'text' &&
          /[\p{L}\p{N}]$/u.test(span.text) &&
          /^[\p{L}\p{N}]/u.test(following.text)));
    const next = marks(span, neighboringWord);
    let common = 0;
    while (common < active.length && active[common]?.open === next[common]?.open) common++;
    for (let i = active.length - 1; i >= common; i--) parts.push(active[i]!.close);
    for (const mark of next.slice(common)) parts.push(mark.open);
    parts.push(renderSpan(span));
    active = next;
  }
  for (let i = active.length - 1; i >= 0; i--) parts.push(active[i]!.close);
  return parts.join('');
}

interface Frame {
  open: string;
  spans: AstSpan[];
  mark?: Mark;
}

function readDestination(input: string, start: number): { url: string; end: number } | undefined {
  if (input[start] !== '(') return;
  const angled = input[start + 1] === '<';
  let pos = start + (angled ? 2 : 1);
  let depth = 0;
  let url = '';
  for (; pos < input.length; pos++) {
    const ch = input[pos]!;
    if (ch === '\\' && /[\\()<>]/.test(input[pos + 1] ?? '')) {
      url += input[++pos];
    } else if (angled && ch === '>' && input[pos + 1] === ')') {
      return { url, end: pos + 2 };
    } else if (!angled && ch === '(') {
      depth++;
      url += ch;
    } else if (!angled && ch === ')') {
      if (!depth) return { url, end: pos + 1 };
      depth--;
      url += ch;
    } else {
      if (ch === '\n') return;
      url += ch;
    }
  }
}

function readMention(url: string): AstMention | undefined {
  const page = /^notion:\/\/page\/([^/?#]+)$/.exec(url)?.[1];
  if (page && NOTION_ID_PATTERN.test(page)) return { type: 'page', pageId: normalizeId(page) };
  const date = /^notion:\/\/date\/([^/?#]+)(?:\?([^#]*))?$/.exec(url);
  if (!date) return;
  try {
    const query = new URLSearchParams(date[2]);
    const end = query.get('end'),
      zone = query.get('time_zone');
    return {
      type: 'date',
      start: decodeURIComponent(date[1]!),
      ...(end !== null ? { end } : {}),
      ...(zone !== null ? { time_zone: zone } : {}),
    };
  } catch {
    return;
  }
}

function readEquation(input: string, start: number): { span: AstSpan; end: number } | undefined {
  let text = '';
  let from = start + 1;
  for (;;) {
    const end = input.indexOf('$', from);
    if (end === -1) return;
    let pos = end;
    while (pos > from && input[pos - 1] === '\\') pos--;
    const count = end - pos;
    text += input.slice(from, pos) + '\\'.repeat(Math.floor(count / 2));
    if (!(count % 2)) return { span: { type: 'equation', expression: text }, end: end + 1 };
    text += '$';
    from = end + 1;
  }
}

function codeEnd(input: string, start: number, width: number): number | undefined {
  let cursor = start;
  for (;;) {
    const next = input.indexOf('`', cursor);
    if (next < 0) return;
    cursor = next + 1;
    while (input[cursor] === '`') cursor++;
    if (cursor - next === width) return next;
  }
}

const specials = /[\\`$[*_~<@\]]/g;
const escapedPunctuation = /^[!-/:-@[-`{-~]$/;

export function parseInline(input: string): AstSpan[] {
  const root: Frame = { open: '', spans: [] };
  const stack = [root];
  let i = 0;
  while (i < input.length) {
    const frame = stack.at(-1)!;
    const text = (value: string) => frame.spans.push({ type: 'text', text: value });
    const ch = input[i]!;
    if (ch === '\\' && escapedPunctuation.test(input[i + 1] ?? '')) {
      text(input[i + 1]!);
      i += 2;
      continue;
    }
    if (
      ch === '_' &&
      /[\p{L}\p{N}]/u.test(input[i - 1] ?? '') &&
      /[\p{L}\p{N}]/u.test(input[i + 1] ?? '')
    ) {
      text('_');
      i++;
      continue;
    }
    if (frame.mark && input.startsWith(frame.mark.close, i)) {
      stack.pop();
      const outer = stack.at(-1)!;
      for (const span of frame.spans)
        outer.spans.push({
          ...span,
          annotations: { ...frame.mark.annotations, ...span.annotations },
        });
      i += frame.mark.close.length;
      continue;
    }
    if (ch === '`') {
      let inner = i + 1;
      while (input[inner] === '`') inner++;
      const width = inner - i;
      const end = codeEnd(input, inner, width);
      if (end !== undefined) {
        let value = input.slice(inner, end);
        if (value.startsWith(' ') && value.endsWith(' ') && /[^ ]/.test(value))
          value = value.slice(1, -1);
        frame.spans.push({ type: 'text', text: value, annotations: { code: true } });
        i = end + width;
      } else {
        text(input.slice(i, inner));
        i = inner;
      }
      continue;
    }
    if (ch === '$') {
      const math = readEquation(input, i);
      if (math) {
        frame.spans.push(math.span);
        i = math.end;
        continue;
      }
    }
    if (ch === '[' || input.startsWith('@[', i)) {
      const open = ch === '[' ? '[' : '@[';
      stack.push({ open, spans: [] });
      i += open.length;
      continue;
    }
    if (ch === ']' && (frame.open === '[' || frame.open === '@[')) {
      const target = readDestination(input, i + 1);
      stack.pop();
      const outer = stack.at(-1)!;
      if (target) {
        const mention = frame.open === '@[' ? readMention(target.url) : undefined;
        if (mention) {
          const label = frame.spans
            .map((s) => (s.type === 'equation' ? s.expression : s.text))
            .join('');
          outer.spans.push({ type: 'mention', mention, text: label });
        } else {
          if (frame.open === '@[') outer.spans.push({ type: 'text', text: '@' });
          for (const span of frame.spans)
            outer.spans.push(span.type === 'text' ? { ...span, href: target.url } : span);
        }
        i = target.end;
      } else {
        outer.spans.push({ type: 'text', text: frame.open });
        for (const span of frame.spans) outer.spans.push(span);
        outer.spans.push({ type: 'text', text: ']' });
        i++;
      }
      continue;
    }
    let mark = delimiters.find((m) => input.startsWith(m.open, i));
    if (ch === '<' && input.startsWith('<span ', i)) {
      const color = /^<span data-color="([a-z_]+)">/i.exec(input.slice(i))?.[1];
      if (color) mark = colorMark(color);
    }
    if (mark) {
      stack.push({ open: mark.open, spans: [], mark });
      i += mark.open.length;
      continue;
    }
    specials.lastIndex = i + 1;
    const end = specials.exec(input)?.index ?? input.length;
    text(input.slice(i, end));
    i = end;
  }
  // Each unclosed frame is its parent's final child. Flatten once even for long literal bracket runs.
  for (const frame of stack.slice(1)) {
    root.spans.push({ type: 'text', text: frame.open });
    for (const span of frame.spans) root.spans.push(span);
  }
  return normalizeSpans(root.spans);
}
