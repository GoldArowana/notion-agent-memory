import { MemoryError } from '../domain/model.js';
export async function readBoundedJson(
  stream: AsyncIterable<Uint8Array | string> = process.stdin,
  limit = 512 * 1024,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (typeof chunk === 'string')
      throw new MemoryError('INVALID_INPUT', 'Authority input must use an unmodified byte stream.');
    size += chunk.byteLength;
    if (size > limit)
      throw new MemoryError('INVALID_INPUT', 'Authority request exceeds size bound.');
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new MemoryError('INVALID_INPUT', 'Authority input must be valid UTF-8 JSON.');
  }
}
