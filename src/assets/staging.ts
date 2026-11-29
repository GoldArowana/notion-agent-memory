import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Modality } from '../domain/types.js';
import { mediaFormat } from './media-format.js';
import { AssetInputError, downloadAsset } from './safe-download.js';
export { AssetInputError } from './safe-download.js';

export interface StageOptions {
  maxBytes: number;
  ingestRoots?: readonly string[];
  stagingDir?: string;
  signal?: AbortSignal;
  download?: typeof downloadAsset;
  onBytes?: (count: number) => void;
}
export interface StagedAsset {
  path: string;
  sha256: string;
  byteSize: number;
  mimeType: string;
  extension: string;
  filename: string;
  cleanup(): Promise<void>;
}

function inside(root: string, filename: string) {
  const rel = relative(root, filename);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function openLocal(filename: string, roots: readonly string[]) {
  if (!isAbsolute(filename) || (process.platform === 'win32' && filename.slice(2).includes(':')))
    throw new AssetInputError('Ingest requires an absolute file path under an allowed root');
  const requested = resolve(filename);
  const root = roots.find((r) => isAbsolute(r) && inside(resolve(r), requested));
  if (!root) throw new AssetInputError('Local file is outside the allowed ingest roots');
  // Check lexical membership before touching any path (including Windows network shares).
  const [base, target] = await Promise.all([realpath(root), realpath(requested)]);
  if (!inside(base, target))
    throw new AssetInputError('Local file is outside the allowed ingest roots');
  const before = await stat(target, { bigint: true });
  if (!before.isFile()) throw new AssetInputError('Ingest requires a regular file');
  const handle = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    const afterPath = await realpath(requested);
    const after = await stat(afterPath, { bigint: true });
    if (
      !opened.isFile() ||
      !inside(base, afterPath) ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.dev !== after.dev ||
      opened.ino !== after.ino
    )
      throw new AssetInputError('Local file changed while opening it for ingest');
    return { handle, size: Number(opened.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

interface SourceStream {
  body: Readable;
  filename: string;
  contentLength?: number;
  contentType?: string;
}

function safeFilename(filename: string, extension: string): string {
  const clean = filename
    .split(/[/\\]/)
    .at(-1)
    ?.replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 225);
  return clean || 'asset.' + extension;
}

function validOptions(options: StageOptions) {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)
    throw new AssetInputError('Media size limit must be a positive safe integer');
  if (options.signal?.aborted) throw new AssetInputError('Media staging was cancelled');
}

async function stage(
  source: SourceStream,
  modality: Modality,
  options: StageOptions,
  remote: boolean,
): Promise<StagedAsset> {
  let dir: string | undefined;
  const cleanup = async () => {
    if (!dir) return;
    try {
      await rm(join(dir, 'body'), { force: true });
      await rmdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new AssetInputError('Could not remove the temporary media file');
    }
  };
  // The origin may abort while the private staging directory is being created.
  source.body.on('error', () => {});
  try {
    if (
      source.contentLength !== undefined &&
      (!Number.isSafeInteger(source.contentLength) ||
        source.contentLength < 0 ||
        source.contentLength > options.maxBytes)
    )
      throw new AssetInputError('Media exceeds the size limit or has an invalid content length');
    const base = options.stagingDir ?? tmpdir();
    if (options.stagingDir) await mkdir(base, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(base, 'kb-asset-'));
    const path = join(dir, 'body');
    const digest = createHash('sha256');
    const prefix = Buffer.alloc(4096);
    let prefixBytes = 0;
    let count = 0;
    let format: ReturnType<typeof mediaFormat> | undefined;
    const validate = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        try {
          count += chunk.length;
          if (remote) options.onBytes?.(chunk.length);
          if (count > options.maxBytes)
            throw new AssetInputError('Media exceeded the configured size limit');
          if (prefixBytes < prefix.length) {
            prefixBytes += chunk.copy(prefix, prefixBytes, 0, prefix.length - prefixBytes);
            if (prefixBytes === prefix.length)
              format = mediaFormat(prefix, modality, source.contentType);
          }
          digest.update(chunk);
          done(null, chunk);
        } catch (error) {
          done(error as Error);
        }
      },
    });
    await pipeline(source.body, validate, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
      signal: options.signal,
    });
    if (count === 0 || (source.contentLength !== undefined && source.contentLength !== count))
      throw new AssetInputError('Empty or truncated media stream');
    const [mimeType, extension] =
      format ?? mediaFormat(prefix.subarray(0, prefixBytes), modality, source.contentType);
    return {
      path,
      sha256: digest.digest('hex'),
      byteSize: count,
      mimeType,
      extension,
      filename: safeFilename(source.filename, extension),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    if (error instanceof AssetInputError) throw error;
    throw new AssetInputError(
      options.signal?.aborted ? 'Media staging was cancelled' : 'Media streaming or staging failed',
    );
  } finally {
    source.body.destroy();
  }
}

export async function stageRemote(
  url: string,
  modality: Modality,
  options: StageOptions,
): Promise<StagedAsset> {
  validOptions(options);
  const source = await (options.download ?? downloadAsset)(url, options.signal);
  let filename = '';
  try {
    filename = decodeURIComponent(new URL(source.url).pathname.split('/').at(-1) ?? '');
  } catch {
    /* Fall back to the verified extension. */
  }
  return stage({ ...source, filename }, modality, options, true);
}

export async function stageLocal(
  path: string,
  modality: Modality,
  options: StageOptions,
): Promise<StagedAsset> {
  validOptions(options);
  try {
    const { handle, size } = await openLocal(path, options.ingestRoots ?? []);
    try {
      return await stage(
        {
          body: handle.createReadStream({ autoClose: false }),
          filename: basename(path),
          contentLength: size,
        },
        modality,
        options,
        false,
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof AssetInputError) throw error;
    throw new AssetInputError('Local file could not be opened for ingest');
  }
}
