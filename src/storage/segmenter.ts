const words = new Intl.Segmenter('zh', { granularity: 'word' });

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const item of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (item.isWordLike) tokens.push(item.segment);
  }
  return tokens;
}

export function searchable(text: string): string {
  return tokenize(text).join(' ');
}

/** Recognize standalone ticket numbers, function names and qualified identifiers. */
export function literalIdentifier(query: string): RegExp | undefined {
  if (
    !/^[\p{L}\d][\p{L}\d_.:/-]{1,127}$/u.test(query) ||
    !(/[_.:/\d-]/.test(query) || /[a-z][A-Z]/.test(query))
  )
    return;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\d_])' + escaped + '(?![\\p{L}\\d_])', 'iu');
}

export function matchExpression(query: string): string | null {
  const tokens = tokenize(query);
  if (!tokens.length) return null;
  const quote = (text: string) => '"' + text.replaceAll('"', '""') + '"';
  const clauses = Array.from(new Set(tokens), quote);
  // A phrase contributes an additional BM25 term when the words occur together.
  if (tokens.length > 1) clauses.unshift(quote(tokens.join(' ')));
  return clauses.join(' OR ');
}

/** Show original punctuation and case around a match even on a long OCR/PDF page. */
export function matchedExcerpt(text: string, terms: readonly string[], maxLength = 400): string {
  if (text.length <= maxLength) return text;
  const lower = text.toLowerCase();
  let index = -1;
  for (const term of terms) {
    index = lower.indexOf(term);
    if (index !== -1) break;
  }
  const start = Math.min(text.length - maxLength, Math.max(0, index - Math.floor(maxLength / 4)));
  return (
    (start ? '…' : '') +
    text.slice(start, start + maxLength) +
    (start + maxLength < text.length ? '…' : '')
  );
}
