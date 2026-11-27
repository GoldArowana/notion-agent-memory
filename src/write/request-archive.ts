import {
  mkdirSync,
  openSync,
  closeSync,
  writeFileSync,
  fsyncSync,
  readFileSync,
  lstatSync,
  renameSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { digest, MemoryError, idSchema } from '../domain/model.js';
import type { WriteRequest } from '../domain/model.js';

export class RequestArchive {
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  private path(id: string): string {
    if (!idSchema.safeParse(id).success)
      throw new MemoryError('INVALID_INPUT', 'Invalid operation_id.');
    return join(this.directory, id.toLowerCase() + '.json');
  }
  read(id: string): WriteRequest | null {
    const path = this.path(id);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode & 0o077)
        throw new MemoryError('STORAGE', 'Request archive is not a private regular file.');
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (
        typeof value.originId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.originId) ||
        value.version !== 1 ||
        value.request.operationId !== id ||
        value.hash !== digest(value.request)
      )
        throw new MemoryError('STORAGE', 'Archived request integrity check failed.');
      return value.request as WriteRequest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  origin(id: string): string | null {
    return this.read(id) ? JSON.parse(readFileSync(this.path(id), 'utf8')).originId : null;
  }
  fingerprint(id: string): string {
    if (!this.read(id)) throw new MemoryError('STORAGE', 'Original archive is missing.');
    return createHash('sha256')
      .update(readFileSync(this.path(id)))
      .digest('hex');
  }
  save(request: WriteRequest, originId: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(originId))
      throw new MemoryError('INVALID_INPUT', 'Stable original journal identity is required.');
    const old = this.read(request.operationId);
    if (old) {
      if (this.origin(request.operationId) !== originId)
        throw new MemoryError(
          'CONFLICT',
          'ORIGIN/JOURNAL_MISMATCH: archived operation has a different original journal.',
        );
      if (digest(old) !== digest(request))
        throw new MemoryError('CONFLICT', 'Archived operation_id has different original content.');
      return false;
    }
    const path = this.path(request.operationId);
    const temporary = path + '.' + randomUUID() + '.prepare';
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, originId, hash: digest(request), request }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The authority flock serializes publication; a crash leaves either the
    // complete canonical archive or an ignored private temporary, never half JSON.
    renameSync(temporary, path);
    const dir = openSync(this.directory, 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    return true;
  }
}
