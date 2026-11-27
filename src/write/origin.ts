import { hostname } from 'node:os';
import { realpathSync } from 'node:fs';
import { digest, MemoryError } from '../domain/model.js';
export function originForCachePath(path: string): string {
  if (path === ':memory:')
    throw new MemoryError(
      'CONFIG',
      'Coordinated writes require a stable durable original journal.',
    );
  const canonical = realpathSync(path);
  return digest({
    host: hostname().toLowerCase(),
    platform: process.platform,
    journal: process.platform === 'win32' ? canonical.toLowerCase() : canonical,
  });
}
