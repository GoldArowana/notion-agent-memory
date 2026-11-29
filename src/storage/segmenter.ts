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
export function matchedExcerpt(text: string, terms: readonly string[]): string {
  if (text.length <= 400) return text;
  const lower = text.toLowerCase();
  let index = -1;
  for (const term of terms) {
    index = lower.indexOf(term);
    if (index !== -1) break;
  }
  const start = Math.min(text.length - 400, Math.max(0, index - 100));
  return (
    (start ? '…' : '') + text.slice(start, start + 400) + (start + 400 < text.length ? '…' : '')
  );
}
