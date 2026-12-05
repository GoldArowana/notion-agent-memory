import { createRequire } from 'node:module';

const metadata = createRequire(import.meta.url)('../package.json') as {
  version: string;
  engines: { node: string };
};

export const packageVersion = metadata.version;
export const nodeEngine = metadata.engines.node;

/** The package declares one inclusive, stable minimum release. */
export function supportsNodeVersion(version: string): boolean {
  const minimum = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(nodeEngine);
  if (!minimum) throw new Error('Expected engines.node to declare a minimum Node.js release.');
  const actual = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version);
  if (!actual) return false;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(actual[index]) - Number(minimum[index]);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
