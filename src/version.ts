import { readFileSync } from 'node:fs';
export const packageVersion: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
export const runtimePatch = '20261123.1';
