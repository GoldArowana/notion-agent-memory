import { openSync, closeSync, fstatSync, constants, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryError, checkSignal } from '../domain/model.js';

export interface OsLease {
  readonly fd: number;
  release(): void;
}
export async function acquireOsLease(path: string, signal: AbortSignal): Promise<OsLease> {
  if (process.platform !== 'linux')
    throw new MemoryError('CONFIG', 'Writer authority requires Linux OS flock.');
  checkSignal(signal);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid!())
      throw new MemoryError(
        'STORAGE',
        'Authority lock must be a private regular file owned by this user.',
      );
    await new Promise<void>((resolve, reject) => {
      // flock(2) locks the inherited open file description. After the child
      // exits, our descriptor retains the lock until release/exit/crash.
      const child = spawn('/usr/bin/flock', ['--exclusive', '--timeout', '110', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd],
        shell: false,
      });
      const abort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', abort, { once: true });
      child.once('error', () => {
        signal.removeEventListener('abort', abort);
        reject(new MemoryError('CONFIG', 'OS writer lock could not start.'));
      });
      child.once('exit', (code) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(new MemoryError('CANCELLED', 'Writer lock wait cancelled.'));
        else if (code !== 0) reject(new MemoryError('STORAGE', 'Writer authority lock timed out.'));
        else resolve();
      });
      if (signal.aborted) abort();
    });
    let released = false;
    return {
      fd,
      release() {
        if (!released) {
          released = true;
          closeSync(fd);
        }
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
