import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const demo = new URL('../dist/cli/demo.js', import.meta.url);
if (!existsSync(demo)) {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc'], { cwd, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/build-vector-kernel.mjs'], { cwd, stdio: 'inherit' });
}
const { runDemo } = await import(demo.href);
await runDemo();
