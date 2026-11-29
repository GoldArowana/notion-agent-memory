import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, openAsBlob } from 'node:fs';
import { copyFile, link, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { emptyPayloadHash, presignS3Get, signS3Request, type S3Credentials } from './s3-sigv4.js';

export interface VaultInput {
  path: string;
  sha256: string;
  byteSize: number;
  mimeType: string;
  extension: string;
}

export interface VaultObject {
  storageBackend: 'local_fs' | 's3_r2';
  storageKey: string;
  persistentUri: string;
  publicUrl: string | null;
  created: boolean;
}

export interface ByteRange {
  start?: number;
  end?: number;
}

export interface AssetVault {
  readonly backend: VaultObject['storageBackend'];
  readonly identity: string;
  publish(staged: VaultInput): Promise<VaultObject>;
  has(key: string): Promise<boolean>;
  persistentUri(key: string): string;
  publicUrl(key: string): string | null;
  accessUrl(key: string, expiresInSeconds?: number): string;
  createReadStream(key: string, range?: ByteRange, signal?: AbortSignal): Promise<Readable>;
}

function checkedKey(key: string): string {
  const match = /^cas\/([0-9a-f]{2})\/([0-9a-f]{2})\/([0-9a-f]{64})\.([a-z0-9]{1,16})$/.exec(key);
  if (!match || !match[3]!.startsWith(match[1]! + match[2]!))
    throw new Error('Invalid CAS storage key');
  return key;
}

function storageKey(input: Omit<VaultInput, 'path'>): string {
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0)
    throw new Error('Invalid blob size');
  const hash = input.sha256;
  return checkedKey(
    'cas/' +
      hash.slice(0, 2) +
      '/' +
      hash.slice(2, 4) +
      '/' +
      hash +
      '.' +
      input.extension.replace(/^\./, ''),
  );
}

function rangeStart(range: ByteRange) {
  const start = range.start ?? 0;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    (range.end !== undefined && (!Number.isSafeInteger(range.end) || range.end < start))
  )
    throw new Error('Invalid byte range');
  return start;
}

function sizeMismatch(): never {
  throw new Error('CAS object size differs from its staged content');
}

function namespace(backend: string, path: string): string {
  return createHash('sha256')
    .update(JSON.stringify([backend, path]))
    .digest('hex');
}

export class LocalFsVault implements AssetVault {
  readonly backend = 'local_fs';
  readonly identity: string;
  private readonly dir: string;

  constructor(directory: string) {
    this.dir = resolve(directory);
    this.identity = namespace(this.backend, this.dir);
  }

  private path(key: string) {
    return join(this.dir, checkedKey(key));
  }
  persistentUri(key: string): string {
    return pathToFileURL(this.path(key)).href;
  }
  accessUrl(key: string): string {
    return this.persistentUri(key);
  }
  publicUrl(_key: string): null {
    return null;
  }

  private async existingSize(key: string): Promise<number | null> {
    try {
      const info = await stat(this.path(key));
      if (!info.isFile()) throw new Error('CAS location is not a file');
      return info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async has(key: string): Promise<boolean> {
    return (await this.existingSize(key)) !== null;
  }

  async publish(input: VaultInput): Promise<VaultObject> {
    const key = storageKey(input);
    const path = this.path(key);
    const out: Omit<VaultObject, 'created'> = {
      storageBackend: this.backend,
      storageKey: key,
      persistentUri: this.persistentUri(key),
      publicUrl: null,
    };
    const existing = await this.existingSize(key);
    if (existing !== null) {
      if (existing !== input.byteSize) sizeMismatch();
      return { ...out, created: false };
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A private file beside its destination can be published atomically even when staging is on another volume.
    const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
    try {
      await copyFile(input.path, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if ((await stat(temp)).size !== input.byteSize) sizeMismatch();
      try {
        await link(temp, path); // Atomic no-replace publication across processes.
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          if ((await this.existingSize(key)) !== input.byteSize) sizeMismatch();
          return { ...out, created: false };
        }
        if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw error;
        // Some removable filesystems lack hard links. A same-directory rename installs complete bytes.
        await rename(temp, path);
      }
      return { ...out, created: true };
    } finally {
      await rm(temp, { force: true });
    }
  }

  async createReadStream(key: string, range?: ByteRange, signal?: AbortSignal): Promise<Readable> {
    const path = this.path(key);
    if (range) rangeStart(range);
    return createReadStream(path, { ...range, ...(signal ? { signal } : {}) });
  }
}

export interface S3VaultOptions {
  endpoint: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}

// Callers with a small in-memory payload can use a Blob. The mirror worker always stages to disk.
type S3Input = VaultInput | (Omit<VaultInput, 'path'> & { blob: Blob });

function baseUrl(raw: string, loopbackHttp: boolean): URL {
  const url = URL.parse(raw);
  const loopback = url && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== 'https:' && !(loopbackHttp && loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid vault endpoint or public URL');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export class S3CompatibleVault implements AssetVault {
  readonly backend = 's3_r2';
  readonly identity: string;
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly cdn: URL | null;
  private readonly creds: S3Credentials;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly now: () => Date;
  private readonly publishing = new Map<string, Promise<VaultObject>>();

  constructor(options: S3VaultOptions) {
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(options.bucket) || options.bucket.includes('..'))
      throw new Error('Invalid S3 bucket');
    const region = options.region ?? 'auto';
    if (
      !/^[a-z0-9-]+$/.test(region) ||
      !options.secretAccessKey ||
      !options.accessKeyId ||
      !/^[A-Za-z0-9_+=.@-]+$/.test(options.accessKeyId)
    )
      throw new Error('Invalid S3 region or credentials');
    this.endpoint = baseUrl(options.endpoint, true);
    this.bucket = options.bucket;
    this.identity = namespace(this.backend, new URL(this.bucket + '/', this.endpoint).href);
    this.cdn = options.publicBaseUrl ? baseUrl(options.publicBaseUrl, false) : null;
    this.creds = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      region,
    };
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  private url(key: string): URL {
    return new URL(this.bucket + '/' + checkedKey(key), this.endpoint);
  }
  persistentUri(key: string): string {
    return 's3://' + this.bucket + '/' + checkedKey(key);
  }
  presignGetUrl(key: string, expiresInSeconds = 900): string {
    return presignS3Get(this.creds, this.url(key), expiresInSeconds, this.now());
  }
  publicUrl(key: string): string | null {
    return this.cdn ? new URL(checkedKey(key), this.cdn).href : null;
  }
  accessUrl(key: string, expiresInSeconds = 900): string {
    return this.presignGetUrl(key, expiresInSeconds);
  }

  private async request(
    method: string,
    key: string,
    extra: HeadersInit = {},
    input?: S3Input,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = this.url(key);
    const headers = signS3Request(
      this.creds,
      method,
      url,
      extra,
      input?.sha256 ?? emptyPayloadHash,
      this.now(),
    );
    const body = input && ('blob' in input ? input.blob : await openAsBlob(input.path));
    if (body && body.size !== input!.byteSize) sizeMismatch();
    return this.fetcher(url, {
      method,
      headers,
      redirect: 'manual',
      ...(body ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private async objectSize(key: string): Promise<number | null> {
    const response = await this.request('HEAD', key);
    await response.body?.cancel();
    if (response.status === 404) return null;
    if (response.status !== 200) throw new Error('S3 HEAD failed (HTTP ' + response.status + ')');
    const length = response.headers.get('content-length');
    if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))
      throw new Error('Invalid S3 object length');
    return Number(length);
  }

  async has(key: string): Promise<boolean> {
    return (await this.objectSize(key)) !== null;
  }

  async publish(input: S3Input): Promise<VaultObject> {
    const key = storageKey(input);
    const inFlight = this.publishing.get(key);
    if (inFlight) return { ...(await inFlight), created: false };
    const work = this.put(key, input);
    this.publishing.set(key, work);
    try {
      return await work;
    } finally {
      this.publishing.delete(key);
    }
  }

  private async put(key: string, input: S3Input): Promise<VaultObject> {
    const out: Omit<VaultObject, 'created'> = {
      storageBackend: this.backend,
      storageKey: key,
      persistentUri: this.persistentUri(key),
      publicUrl: this.publicUrl(key),
    };
    const existing = await this.objectSize(key);
    if (existing !== null) {
      if (existing !== input.byteSize) sizeMismatch();
      return { ...out, created: false };
    }
    const response = await this.request(
      'PUT',
      key,
      {
        'content-type': input.mimeType,
        'content-length': String(input.byteSize),
        'if-none-match': '*',
      },
      input,
    );
    await response.body?.cancel();
    if (response.status === 412 || response.status === 409) {
      // Another process can publish this digest after our HEAD.
      if ((await this.objectSize(key)) === input.byteSize) return { ...out, created: false };
    }
    if (!response.ok) throw new Error('S3 PUT failed (HTTP ' + response.status + ')');
    return { ...out, created: true };
  }

  async createReadStream(key: string, range?: ByteRange, signal?: AbortSignal): Promise<Readable> {
    const start = range ? rangeStart(range) : null;
    const headers = start === null ? {} : { range: 'bytes=' + start + '-' + (range?.end ?? '') };
    const response = await this.request('GET', key, headers, undefined, signal);
    if (response.status !== (range ? 206 : 200) || !response.body) {
      await response.body?.cancel();
      throw new Error('S3 GET failed (HTTP ' + response.status + ')');
    }
    if (range) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
      if (
        !match ||
        Number(match[1]) !== start ||
        Number(match[2]) !== Math.min(range.end ?? Infinity, Number(match[3]) - 1)
      ) {
        await response.body.cancel();
        throw new Error('Unexpected S3 content range');
      }
    }
    return Readable.from(response.body, { objectMode: false });
  }
}
