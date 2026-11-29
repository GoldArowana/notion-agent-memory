import type { Modality } from '../domain/types.js';
import { AssetInputError } from './safe-download.js';

type Signature = readonly [mime: string, extension: string];
const png = Buffer.from('89504e470d0a1a0a', 'hex');

function fromMagic(b: Buffer, modality: Modality, declared: string): Signature | undefined {
  const marker = (s: string, at = 0) => b.toString('latin1', at, at + s.length) === s;
  if (b.subarray(0, 8).equals(png)) return ['image/png', 'png'];
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['image/jpeg', 'jpg'];
  if (marker('GIF89a') || marker('GIF87a')) return ['image/gif', 'gif'];
  if (marker('II\x2a\0') || marker('MM\0\x2a')) return ['image/tiff', 'tif'];
  if (marker('BM') && b.length >= 26 && b.readUInt32LE(10) >= 14) return ['image/bmp', 'bmp'];
  if (marker('%PDF-')) return ['application/pdf', 'pdf'];
  if (marker('RIFF') || marker('RF64')) {
    if (marker('WEBP', 8) && marker('VP8', 12)) return ['image/webp', 'webp'];
    if (marker('WAVE', 8)) return ['audio/wav', 'wav'];
    if (marker('AVI ', 8)) return ['video/x-msvideo', 'avi'];
  }
  if (marker('fLaC')) return ['audio/flac', 'flac'];
  if (
    marker('ID3') ||
    (b[0] === 0xff &&
      b[1] !== undefined &&
      (b[1] & 0xe0) === 0xe0 &&
      (b[1] & 0x06) !== 0 &&
      (b[1] & 0x18) !== 0x08)
  )
    return ['audio/mpeg', 'mp3'];
  if (b[0] === 0xff && b[1] !== undefined && (b[1] & 0xf6) === 0xf0) return ['audio/aac', 'aac'];
  if (marker('OggS\0')) {
    if (b.includes(Buffer.from('theora'))) return ['video/ogg', 'ogv'];
    return ['audio/ogg', 'ogg'];
  }
  // The ISO base media container is shared by still images, video and audio.
  if (b.length >= 16 && marker('ftyp', 4)) {
    const size = b.readUInt32BE();
    if (size < 16 || size % 4 !== 0) return undefined;
    const brands = new Set([b.toString('latin1', 8, 12)]);
    for (let i = 16; i + 4 <= Math.min(size, b.length); i += 4)
      brands.add(b.toString('latin1', i, i + 4));
    if (brands.has('avif') || brands.has('avis')) return ['image/avif', 'avif'];
    if (brands.has('heic') || brands.has('heix')) return ['image/heic', 'heic'];
    if (brands.has('mif1') || brands.has('msf1')) return ['image/heif', 'heif'];
    if (brands.has('M4A ') || brands.has('M4B ')) return ['audio/mp4', 'm4a'];
    if (brands.has('qt  ')) return ['video/quicktime', 'mov'];
    if ([...brands].some((s) => /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(s)))
      // The generic container's CAS extension must be stable across references,
      // including an audio-only interpretation of the same bytes.
      return [modality === 'audio' || declared === 'audio/mp4' ? 'audio/mp4' : 'video/mp4', 'mp4'];
  }
  if (
    b[0] === 0x1a &&
    b[1] === 0x45 &&
    b[2] === 0xdf &&
    b[3] === 0xa3 &&
    b.includes(Buffer.from('webm'))
  ) {
    return modality === 'audio' || declared === 'audio/webm'
      ? ['audio/webm', 'webm']
      : ['video/webm', 'webm'];
  }
  if (marker('PK\x03\x04') || marker('PK\x05\x06')) return ['application/zip', 'zip'];
  if (b[0] === 0x1f && b[1] === 0x8b && b[2] === 0x08) return ['application/gzip', 'gz'];
}

const aliases: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-flac': 'audio/flac',
  'audio/x-m4a': 'audio/mp4',
  'application/x-pdf': 'application/pdf',
  'application/x-zip-compressed': 'application/zip',
  'application/x-gzip': 'application/gzip',
};

// These document formats can be stored as opaque attachments without publishing
// their origin-supplied media type or filename extension.
const opaqueDocuments = new Set([
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/markdown',
  'application/json',
  'application/ld+json',
  'application/x-ndjson',
]);

/** Sniff bytes before selecting the public object MIME or CAS extension. */
export function mediaFormat(prefix: Buffer, modality: Modality, contentType = ''): Signature {
  const type = contentType.split(';', 1)[0]!.trim().toLowerCase();
  const declared = aliases[type] ?? type;
  const generic =
    !declared || declared === 'application/octet-stream' || declared === 'binary/octet-stream';
  const result = fromMagic(prefix, modality, declared);
  if (!result) {
    // Unknown generic attachments are served as binary, never as active browser content.
    const legacyOffice =
      ['application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint'].includes(
        declared,
      ) && prefix.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
    if (modality === 'file' && (generic || opaqueDocuments.has(declared) || legacyOffice))
      return ['application/octet-stream', 'bin'];
    throw new AssetInputError('Media bytes do not match a supported file signature');
  }
  const [mime] = result;
  if (
    modality !== 'file' &&
    (modality === 'pdf' ? mime !== 'application/pdf' : !mime.startsWith(modality + '/'))
  )
    throw new AssetInputError('Media signature does not match the requested modality');
  const containerType =
    (mime.endsWith('/ogg') && declared === 'application/ogg') ||
    (mime === 'application/zip' &&
      (declared.startsWith('application/vnd.openxmlformats-officedocument.') ||
        declared.startsWith('application/vnd.oasis.opendocument.') ||
        declared === 'application/epub+zip'));
  if (!generic && !containerType && mime !== declared)
    throw new AssetInputError('Media content type disagrees with its file signature');
  return result;
}
