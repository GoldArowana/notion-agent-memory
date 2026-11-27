import { rmSync } from 'node:fs';
// Build output only; the cache is never stored in dist.
rmSync(new URL('../dist/', import.meta.url), { recursive: true, force: true });
