// Explicit CJK bigrams keep two-character queries useful without a downloaded model.
export function tokens(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const out: string[] = [];
  for (const match of normalized.matchAll(
    /[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu,
  )) {
    const word = match[0];
    if (/^\p{Script=Han}+$/u.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) out.push(word);
      else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i]! + chars[i + 1]!);
    } else out.push(word);
  }
  return out;
}
export function matchQuery(query: string): string {
  return [...new Set(tokens(query))]
    .slice(0, 64)
    .map((t) => `"${t.replaceAll('"', '""')}"`)
    .join(' AND ');
}
