import { normalizeId } from '../domain/types.js';

export function companionLink(mediaId: string): string {
  return 'https://www.notion.so/' + normalizeId(mediaId).replaceAll('-', '') + '?kb-media-index=1';
}

export function companionMediaId(type: string, payload: Record<string, unknown>): string | null {
  if (type !== 'toggle' || !Array.isArray(payload.rich_text)) return null;
  for (const span of payload.rich_text) {
    const url = span?.text?.link?.url ?? span?.href;
    const match =
      typeof url === 'string' &&
      /^https:\/\/www\.notion\.so\/([a-f0-9]{32})\?kb-media-index=1$/.exec(url);
    if (match) return normalizeId(match[1]!);
  }
  return null;
}
