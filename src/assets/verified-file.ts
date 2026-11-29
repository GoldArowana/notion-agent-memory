import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AssetBlob } from '../storage/asset-store.js';
import type { AssetVault } from './vault.js';

/** Borrow a private, size- and checksum-verified copy of a CAS object for a bounded operation. */
export async function withVerifiedFile<T>(
  vault: AssetVault,
  blob: AssetBlob,
  maxBytes: number,
  signal: AbortSignal,
  work: (path: string) => Promise<T>,
): Promise<T> {
  if (blob.storage_backend !== vault.backend || blob.byte_size <= 0 || blob.byte_size > maxBytes)
    throw new Error('Asset cannot be read from this vault or exceeds the configured size limit.');
  const dir = await mkdtemp(join(tmpdir(), 'notion-vault-'));
  const path = join(dir, 'input.' + (blob.storage_key.match(/\.([a-z0-9]{1,16})$/)?.[1] ?? 'bin'));
  try {
    const digest = createHash('sha256');
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > blob.byte_size) return done(new Error('Unexpected length of vault object'));
        digest.update(chunk);
        done(null, chunk);
      },
    });
    signal.throwIfAborted();
    const source = await vault.createReadStream(blob.storage_key, undefined, signal);
    await pipeline(source, check, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
      signal,
    });
    if (size !== blob.byte_size || digest.digest('hex') !== blob.sha256)
      throw new Error('Vault object does not match its stored checksum.');
    return await work(path);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
