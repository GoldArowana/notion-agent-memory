// Protect simple bare drive-absolute Windows path tokens before Markdown parsing.
// Backslashes are data, never Markdown escape instructions. The only inserted
// characters are the two code-span delimiters; the path bytes remain unchanged.
// Existing code spans (including multiline spans), fenced code and indented
// code lines stay byte-for-byte intact. Ambiguous paths with spaces or Markdown
// delimiters should be authored explicitly as code, rather than guessed here.
function codeRuns(markdown: string): Map<number, { end: number; closeEnd?: number }> {
  const backticks = new Map<number, { end: number; closeEnd?: number }>();
  const nextRun = new Map<number, number>();
  const runs = [...markdown.matchAll(/`+/g)];
  for (const run of runs.reverse()) {
    const start = run.index!;
    const length = run[0].length;
    const closeStart = nextRun.get(length);
    backticks.set(start, {
      end: start + length,
      ...(closeStart === undefined ? {} : { closeEnd: closeStart + length }),
    });
    nextRun.set(length, start);
  }
  return backticks;
}
function escaped(markdown: string, index: number): boolean {
  let count = 0;
  for (let j = index - 1; j >= 0 && markdown[j] === '\\'; j--) count++;
  return count % 2 !== 0;
}
function encodeMarkdown(markdown: string): { markdown: string; normalization: string[] } {
  const backticks = codeRuns(markdown);
  const output: string[] = [];
  const normalization = new Set<string>();
  let fence: { character: string; length: number } | undefined;
  let i = 0;
  while (i < markdown.length) {
    if (i === 0 || markdown[i - 1] === '\n') {
      const newline = markdown.indexOf('\n', i);
      const end = newline < 0 ? markdown.length : newline + 1;
      const line = markdown.slice(i, end).replace(/\r?\n$/, '');
      const marker = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
      if (fence) {
        const close = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/)?.[1];
        if (close && close[0] === fence.character && close.length >= fence.length)
          fence = undefined;
        output.push(markdown.slice(i, end));
        i = end;
        continue;
      }
      if (marker || /^(?: {4}| {0,3}\t)/.test(line)) {
        if (marker) fence = { character: marker[1]![0]!, length: marker[1]!.length };
        output.push(markdown.slice(i, end));
        i = end;
        continue;
      }
    }
    const run = backticks.get(i);
    if (run) {
      const end = !escaped(markdown, i) && run.closeEnd !== undefined ? run.closeEnd : run.end;
      output.push(markdown.slice(i, end));
      i = end;
      continue;
    }
    // User-authored links, reference labels, autolinks and URLs are already
    // deliberate Markdown. Conservatively leave each complete unit alone.
    if (markdown[i] === '[') {
      let depth = 1;
      let end = i + 1;
      for (; end < markdown.length && depth > 0; end++) {
        if (escaped(markdown, end)) continue;
        if (markdown[end] === '[') depth++;
        if (markdown[end] === ']') depth--;
      }
      if (depth === 0) {
        const opener = markdown[end];
        if (opener === '(' || opener === '[') {
          const closer = opener === '(' ? ')' : ']';
          depth = 1;
          for (let at = end + 1; at < markdown.length; at++) {
            if (escaped(markdown, at)) continue;
            if (markdown[at] === opener) depth++;
            if (markdown[at] === closer) depth--;
            if (depth === 0) {
              end = at + 1;
              break;
            }
          }
        }
        output.push(markdown.slice(i, end));
        i = end;
        continue;
      }
    }
    const explicit = markdown.slice(i).match(/^(?:https?:\/\/|mailto:)[^\s<>]+|^<[^>\r\n]*>/i)?.[0];
    if (explicit) {
      output.push(explicit);
      i += explicit.length;
      continue;
    }
    // Exclude link destinations and drive-like substrings inside URLs/words.
    // Chinese punctuation ends a token without modifying its path characters.
    const previous = i === 0 ? '' : markdown[i - 1]!;
    if (
      /[A-Za-z]/.test(markdown[i]!) &&
      markdown[i + 1] === ':' &&
      markdown[i + 2] === '\\' &&
      !/[A-Za-z0-9_./\\:([\]]/.test(previous)
    ) {
      const path = markdown
        .slice(i)
        .match(/^[A-Za-z]:\\[^\s<>"'|?*`()\[\]{},;!，。；！？、：（）]+/u)?.[0];
      if (path) {
        const literal = path.replace(/[.]+$/, '');
        output.push('`' + literal + '`');
        normalization.add('windows-absolute-path-code-protection');
        i += literal.length;
        continue;
      }
    }
    // This exact allowlist addresses observed Notion filename autolinking.
    // Do not generalize to arbitrary extensions, URLs, email or path fragments.
    const filename = markdown.slice(i).match(/^(?:AGENTS\.md|README\.md|SKILL\.md)/)?.[0];
    if (
      filename &&
      !/[A-Za-z0-9_./\\:@(\[<!-]/.test(previous) &&
      !/[A-Za-z0-9_./\\:@-]/.test(markdown[i + filename.length] ?? '')
    ) {
      output.push('`' + filename + '`');
      normalization.add('technical-basename-code-protection');
      i += filename.length;
      continue;
    }
    output.push(markdown[i]!);
    i++;
  }
  return { markdown: output.join(''), normalization: [...normalization] };
}
export function prepareMarkdown(markdown: string): string {
  return encodeMarkdown(markdown).markdown;
}

// Notion v1 renders adjacent top-level blocks with one LF and strips ordinary
// empty separator lines. Keep every nonempty line unchanged and never alter
// fenced-code bytes. This intentionally is not a general Markdown AST matcher.
// See https://developers.notion.com/guides/data-apis/working-with-markdown-content
function hasIndentedCodeCandidate(markdown: string): boolean {
  let fence: { character: string; length: number } | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (close && close[0] === fence.character && close.length >= fence.length) fence = undefined;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)?.[1];
    if (open) {
      fence = { character: open[0]!, length: open.length };
      continue;
    }
    // An indented list continuation can resemble a code block. Fail closed
    // for normalization of either; exact equality still accepts both. Never
    // collapse a possible code blank line or change its CRLF bytes.
    if (/^(?: {4}| {0,3}\t)[^\r\n]*\S/.test(line)) return true;
  }
  return false;
}
export function canonicalMarkdown(markdown: string): string {
  if (hasIndentedCodeCandidate(markdown)) return markdown;
  const lines = markdown.match(/[^\n]*(?:\n|$)/g) ?? [];
  const backticks = codeRuns(markdown);
  const output: { value: string; separator: boolean }[] = [];
  let fence: { character: string; length: number } | undefined;
  let offset = 0;
  let inlineEnd = 0;
  for (const raw of lines) {
    if (!raw) continue;
    const start = offset;
    offset += raw.length;
    const hasLf = raw.endsWith('\n');
    const rawContent = hasLf ? raw.slice(0, -1) : raw;
    const content = hasLf && rawContent.endsWith('\r') ? rawContent.slice(0, -1) : rawContent;
    if (fence) {
      const close = content.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      const closeMarker = close?.[1];
      if (closeMarker && closeMarker[0] === fence.character && closeMarker.length >= fence.length) {
        // The closing delimiter is outside the code body. Its separator
        // newline can be normalized, but its indentation stays exact.
        output.push({ value: content + (hasLf ? '\n' : ''), separator: true });
        fence = undefined;
      } else {
        output.push({ value: raw, separator: false });
      }
      continue;
    }
    // Empty lines and CRLF inside a multiline code span are content, not block
    // separators. Protect them without removing or generalizing delimiters.
    if (inlineEnd > start) {
      if (inlineEnd > offset - (hasLf ? 1 : 0)) {
        output.push({ value: raw, separator: false });
        continue;
      }
    }
    // Only truly empty lines are separators. A whitespace-only line may be
    // semantically meaningful, so it remains subject to strict comparison.
    if (content === '') continue;
    const open = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const openMarker = open?.[1];
    if (openMarker) fence = { character: openMarker.charAt(0), length: openMarker.length };
    if (!openMarker) {
      for (let at = Math.max(start, inlineEnd); at < offset; at++) {
        const run = backticks.get(at);
        if (run && !escaped(markdown, at) && run.closeEnd !== undefined) {
          inlineEnd = run.closeEnd;
          at = inlineEnd - 1;
        }
      }
      if (inlineEnd > offset - (hasLf ? 1 : 0)) {
        output.push({ value: raw, separator: false });
        continue;
      }
    }
    output.push({
      value: content + (hasLf ? '\n' : ''),
      separator: !openMarker,
    });
  }
  // A final block separator is not part of the page body. Do not trim inside
  // an unclosed fence; that input remains conservatively byte-sensitive.
  const last = output.at(-1);
  if (!fence && last?.separator) last.value = last.value.replace(/\n$/, '');
  return output.map((part) => part.value).join('');
}

export function compareMarkdown(
  expected: string,
  actual: string,
): {
  equal: boolean;
  exact: boolean;
  normalization: string[];
} {
  const encoded = encodeMarkdown(expected);
  const prepared = encoded.markdown;
  if (prepared === expected && expected === actual)
    return { equal: true, exact: true, normalization: [] };
  const normalization = encoded.normalization;
  if (prepared !== actual)
    normalization.push('empty-block-separators', 'outside-code-crlf', 'final-block-separator');
  return {
    // Never transform actual input or strip generic inline-code delimiters.
    // Missing/changed path characters, H1 or code bytes remain a mismatch.
    equal: canonicalMarkdown(prepared) === canonicalMarkdown(actual),
    exact: false,
    normalization,
  };
}
