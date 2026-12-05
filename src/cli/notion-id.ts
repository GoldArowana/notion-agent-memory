import { normalizeId, NOTION_ID_PATTERN } from '../domain/types.js';

export function parseNotionId(raw: string): string {
  const value = raw.trim();
  if (NOTION_ID_PATTERN.test(value)) return normalizeId(value);
  if (URL.canParse(value)) {
    const url = new URL(value);
    if (
      /^https?:$/.test(url.protocol) &&
      /(?:^|\.)notion\.(?:so|site)$/i.test(url.hostname) &&
      !url.username &&
      !url.password
    ) {
      // Query parameters and fragments can identify views and blocks on a different object.
      const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
      const id = last.match(/(?:^|-)([a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i)?.[1];
      if (id) return normalizeId(id);
    }
  }
  throw new Error('Expected a Notion page or database URL, or a Notion UUID.');
}
