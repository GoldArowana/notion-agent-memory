import { createHash } from 'node:crypto';
import { MemoryError, digest, idSchema } from '../domain/model.js';
import type { WriteRequest } from '../domain/model.js';

const prefix = 'notion-memory:raw-markdown:';
const v2 = `${prefix}v2;encoding=base64;`;
export const rawHash = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');
const rich = (text: string) => ({ type: 'text', text: { content: text } });
export function rawContainer(request: WriteRequest) {
  const text = request.input!.markdown;
  if (!text.length || text.length > 50000 || Buffer.from(text, 'utf8').toString('utf8') !== text)
    throw new MemoryError(
      'INVALID_INPUT',
      'Raw Markdown must be well-formed Unicode within the declared 50000-character limit.',
    );
  // Real Notion code text normalizes CRLF to LF. Only canonical ASCII base64
  // goes on the wire; the original UTF-8 hash and request digest stay unchanged.
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  const parts: string[] = [];
  for (let at = 0; at < encoded.length; at += 2000) parts.push(encoded.slice(at, at + 2000));
  // 50000 UTF-16 code units require at most 150000 UTF-8 bytes, hence exactly
  // 200000 base64 characters / 100 rich-text items at the worst-case boundary.
  if (parts.length > 100)
    throw new MemoryError('INVALID_INPUT', 'Raw container exceeds Notion rich-text item limit.');
  return {
    object: 'block',
    type: 'code',
    code: {
      language: 'plain text',
      rich_text: parts.map(rich),
      caption: [
        rich(
          `${v2}sha256=${rawHash(text)};operation=${request.operationId};request=${digest(request)}`,
        ),
      ],
    },
  };
}
function literal(items: unknown, maxLength = 2000): string {
  if (!Array.isArray(items) || items.length > 100)
    throw new MemoryError('INCOMPLETE', 'Invalid raw-container rich text.');
  let total = 0;
  return items
    .map((item: any) => {
      if (
        !item ||
        item.type !== 'text' ||
        typeof item.text?.content !== 'string' ||
        item.text.content.length > maxLength ||
        item.text.link ||
        item.href ||
        (item.plain_text !== undefined && item.plain_text !== item.text.content) ||
        (item.annotations &&
          Object.entries(item.annotations).some(([key, value]) =>
            key === 'color' ? value !== 'default' : value !== false,
          ))
      )
        throw new MemoryError(
          'INCOMPLETE',
          'Raw-container text has unsupported formatting or content.',
        );
      total += item.text.content.length;
      if (total > maxLength)
        throw new MemoryError('INCOMPLETE', 'Raw-container text exceeds its total limit.');
      return item.text.content;
    })
    .join('');
}
export function rawContainerEncoding(blocks: any[]): 'raw-markdown-v1' | 'raw-markdown-v2' {
  const caption = literal(blocks[0]?.code?.caption);
  return caption.startsWith(v2) ? 'raw-markdown-v2' : 'raw-markdown-v1';
}
export function decodeRawContainer(
  blocks: any[],
  operationId: string,
  requestHash: string,
): string | null {
  const marked = blocks.filter(
    (block) =>
      block.type === 'code' &&
      Array.isArray(block.code?.caption) &&
      block.code.caption.some(
        (t: any) => typeof t.text?.content === 'string' && t.text.content.startsWith(prefix),
      ),
  );
  if (!marked.length) return null;
  if (blocks.length !== 1 || marked.length !== 1)
    throw new MemoryError(
      'INCOMPLETE',
      'Raw container must be the single complete top-level block.',
    );
  const block = marked[0];
  if (
    block.has_children ||
    block.in_trash ||
    block.archived ||
    block.code.language !== 'plain text'
  )
    throw new MemoryError('INCOMPLETE', 'Unsupported raw-container block shape.');
  const caption = literal(block.code.caption);
  const isV2 = caption.startsWith(v2);
  const match = caption.match(
    isV2
      ? /^notion-memory:raw-markdown:v2;encoding=base64;sha256=([a-f0-9]{64});operation=([a-f0-9-]{32,36});request=([a-f0-9]{64})$/i
      : /^notion-memory:raw-markdown:v1;sha256=([a-f0-9]{64});operation=([a-f0-9-]{32,36});request=([a-f0-9]{64})$/i,
  );
  // Notion may merge adjacent response rich-text items. The 2000-character
  // item bound applies to requests; response content is bounded in aggregate.
  let text = literal(block.code.rich_text, isV2 ? 200000 : 50000);
  if (isV2) {
    if (
      !text.length ||
      text.length > 200000 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)
    )
      throw new MemoryError('INCOMPLETE', 'Raw v2 requires canonical base64 without whitespace.');
    const bytes = Buffer.from(text, 'base64');
    if (bytes.toString('base64') !== text || bytes.length > 150000)
      throw new MemoryError('INCOMPLETE', 'Raw v2 base64 is noncanonical or too large.');
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new MemoryError('INCOMPLETE', 'Raw v2 contains invalid UTF-8.');
    }
  }
  if (
    !match ||
    !idSchema.safeParse(match[2]).success ||
    Buffer.from(text, 'utf8').toString('utf8') !== text ||
    match[1] !== rawHash(text) ||
    match[2] !== operationId ||
    match[3] !== requestHash ||
    !text.length ||
    text.length > 50000
  )
    throw new MemoryError(
      'INCOMPLETE',
      'Raw-container marker, operation binding or original UTF-8 hash differs.',
    );
  return text;
}
