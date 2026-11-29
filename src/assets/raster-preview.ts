import { crc32 } from 'node:zlib';
import { mediaFormat } from './media-format.js';

type Size = readonly [number, number];
const invalid = (): never => {
  throw new Error('Invalid or incomplete vault image');
};
function png(b: Buffer): Size | null {
  let size: Size | undefined,
    hasData = false;
  for (let at = 8; at + 12 <= b.length;) {
    const length = b.readUInt32BE(at),
      end = at + 8 + length;
    if (end + 4 > b.length || crc32(b.subarray(at + 4, end)) !== b.readUInt32BE(end))
      return invalid();
    const name = b.toString('ascii', at + 4, at + 8);
    if (at === 8 && (name !== 'IHDR' || length !== 13)) return invalid();
    if (name === 'IHDR') {
      if (size || length !== 13) return invalid();
      size = [b.readUInt32BE(at + 8), b.readUInt32BE(at + 12)];
    }
    if (name === 'acTL') return null; // Animated previews need a separate total-frame budget.
    if (name === 'IDAT' && length) hasData = true;
    if (name === 'IEND')
      return size && hasData && !length && end + 4 === b.length ? size : invalid();
    at = end + 4;
  }
  return invalid();
}

function jpeg(b: Buffer): Size | null {
  if (b.length < 16 || b.readUInt16BE(b.length - 2) !== 0xffd9) return invalid();
  let size: Size | undefined;
  for (let at = 2; at + 4 < b.length;) {
    if (b[at++] !== 255) return invalid();
    while (b[at] === 255) at++;
    const marker = b[at++]!,
      length = b.readUInt16BE(at);
    if (length < 2 || at + length > b.length) return invalid();
    if (marker === 0xda) return size && at + length < b.length - 2 ? size : invalid();
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (size || length < 8) return invalid();
      size = [b.readUInt16BE(at + 5), b.readUInt16BE(at + 3)];
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return null;
    at += length;
  }
  return invalid();
}

function gif(b: Buffer): Size | null {
  if (b.length < 14) return invalid();
  const width = b.readUInt16LE(6),
    height = b.readUInt16LE(8);
  const palette = (flags: number) => (flags & 128 ? 3 * (2 << (flags & 7)) : 0);
  let frame = false;
  for (let at = 13 + palette(b[10]!); at < b.length;) {
    const marker = b[at++];
    if (marker === 0x3b) return frame && at === b.length ? [width, height] : invalid();
    if (marker === 0x2c) {
      if (frame) return null;
      if (at + 10 > b.length) return invalid();
      const w = b.readUInt16LE(at + 4),
        h = b.readUInt16LE(at + 6);
      if (!w || !h || b.readUInt16LE(at) + w > width || b.readUInt16LE(at + 2) + h > height)
        return invalid();
      at += 9 + palette(b[at + 8]!);
      if (at >= b.length || b[at]! < 2 || b[at]! > 8) return invalid();
      at++;
      frame = true;
    } else if (marker === 0x21) at++;
    else return invalid();
    while (at < b.length && b[at]) at += 1 + b[at]!;
    if (at++ >= b.length) return invalid();
  }
  return invalid();
}

function webp(b: Buffer): Size | null {
  if (b.length < 26 || b.readUInt32LE(4) + 8 !== b.length) return invalid();
  let size: Size | undefined, canvas: Size | undefined;
  for (let at = 12; at < b.length;) {
    if (at + 8 > b.length) return invalid();
    const name = b.toString('ascii', at, at + 4),
      length = b.readUInt32LE(at + 4),
      start = at + 8;
    if (start + length + (length % 2) > b.length) return invalid();
    if (name === 'ANIM' || name === 'ANMF') return null;
    if (name === 'VP8X') {
      if (length !== 10 || canvas) return invalid();
      if (b[start]! & 2) return null;
      canvas = [b.readUIntLE(start + 4, 3) + 1, b.readUIntLE(start + 7, 3) + 1];
    }
    if (name === 'VP8 ') {
      if (size || length <= 10 || b[start]! & 1 || b.readUIntBE(start + 3, 3) !== 0x9d012a)
        return invalid();
      size = [b.readUInt16LE(start + 6) & 0x3fff, b.readUInt16LE(start + 8) & 0x3fff];
    }
    if (name === 'VP8L') {
      if (size || length <= 5 || b[start] !== 0x2f) return invalid();
      const bits = b.readUInt32LE(start + 1);
      size = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    at = start + length + (length % 2);
  }
  if (!size || (canvas && (size[0] !== canvas[0] || size[1] !== canvas[1]))) return invalid();
  return size;
}

/** Limit the decoded pixel allocation independently of the compressed CAS size. */
export function rasterPreview(bytes: Buffer, expected: string) {
  const [mimeType] = mediaFormat(bytes, 'image', expected);
  const parsers: Record<string, (b: Buffer) => Size | null> = {
    'image/png': png,
    'image/jpeg': jpeg,
    'image/gif': gif,
    'image/webp': webp,
  };
  const size = parsers[mimeType]?.(bytes);
  if (!size) return { status: 'unsupported_format' } as const;
  const [width, height] = size;
  if (!width || !height) return invalid();
  if (width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024)
    return { status: 'too_large' } as const;
  return { status: 'included', mimeType } as const;
}
