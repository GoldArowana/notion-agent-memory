import { z } from 'zod';
import {
  MODALITIES,
  normalizeId,
  NOTION_ID_PATTERN,
  type CreateInput,
  type Modality,
} from '../domain/types.js';
import type { AstBlock, AstSpan } from '../notion/ast.js';
import { parseMarkdown, renderMarkdown } from '../notion/markdown-codec.js';
import { externalEmbedUrl } from './media-ingestion.js';

/** Carries only a field name or a static explanation suitable for the HTTP response. */
export class CaptureInputError extends Error {}

const fields = z.strictObject({
  operation_id: z.string().regex(NOTION_ID_PATTERN),
  title: z.string().optional(),
  markdown: z.string().optional(),
  url: z.string().min(1).optional(),
  media_url: z.string().min(1).optional(),
  modality: z.enum(MODALITIES).optional(),
  caption: z.string().optional(),
  scope: z.string().optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
});

function captureUrl(value: string, media: boolean): URL {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new CaptureInputError('Capture requires an HTTP(S) URL without embedded credentials');
  if (media) {
    const durable = externalEmbedUrl(url.href);
    if (!durable)
      throw new CaptureInputError(
        'media_url must be a persistent HTTPS URL suitable for a Notion block',
      );
    return new URL(durable);
  }
  return url;
}

function inferModality(url: URL): Modality {
  const ext = url.pathname.split('.').at(-1)?.toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext && /^(?:png|jpe?g|gif|webp|avif|heic|tiff?|bmp)$/.test(ext)) return 'image';
  if (ext && /^(?:aac|flac|m4a|mp3|oga|ogg|opus|wav)$/.test(ext)) return 'audio';
  if (ext && /^(?:avi|m4v|mkv|mov|mp4|ogv|webm)$/.test(ext)) return 'video';
  return 'file';
}

/** One guarded create carries the complete capture, including both native link and media blocks. */
export function capturePageInput(payload: unknown): CreateInput {
  const parsed = fields.safeParse(payload);
  if (!parsed.success)
    throw new CaptureInputError(
      'Invalid capture field: ' + String(parsed.error.issues[0]?.path[0] ?? 'request'),
    );
  const input = parsed.data;
  const source = input.url === undefined ? null : captureUrl(input.url, false);
  const media = input.media_url === undefined ? null : captureUrl(input.media_url, true);
  if (!media && (input.modality !== undefined || input.caption !== undefined))
    throw new CaptureInputError('modality and caption require media_url');
  const explicitTitle = input.title?.trim();
  const firstLine = input.markdown
    ?.trim()
    .split(/\r?\n/, 1)[0]
    ?.replace(/^#{1,6}\s+/, '');
  const title =
    explicitTitle ||
    (firstLine && Array.from(firstLine).slice(0, 120).join('')) ||
    source?.hostname ||
    media?.hostname;
  if (!title) throw new CaptureInputError('Provide at least a title, markdown, url or media_url');
  const additions: AstBlock[] = [];
  if (source) additions.push({ type: 'bookmark', url: source.href, caption: [], children: [] });
  if (media) {
    const label = input.caption ?? explicitTitle;
    const caption: AstSpan[] = label ? [{ type: 'text', text: label }] : [];
    additions.push({
      type: input.modality ?? inferModality(media),
      hosting_type: 'external',
      url: media.href,
      caption,
      children: [],
    });
  }
  let markdown: string;
  try {
    const body = parseMarkdown(input.markdown ?? '');
    markdown = renderMarkdown([...body, ...additions]);
  } catch {
    throw new CaptureInputError('Invalid capture Markdown');
  }
  return {
    operation_id: normalizeId(input.operation_id),
    title,
    ...(markdown ? { markdown } : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.tags !== undefined ? { tags: input.tags } : {}),
  };
}
