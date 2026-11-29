import { readFile, writeFile } from 'node:fs/promises';
import wabt from 'wabt';

const source = new URL('../src/search/dot-kernel.wat', import.meta.url);
const output = new URL('../dist/search/dot-kernel.wasm', import.meta.url);
const compiler = await wabt();
const module = compiler.parseWat('dot-kernel.wat', await readFile(source, 'utf8'));
try {
  module.validate();
  await writeFile(output, module.toBinary({}).buffer);
} finally {
  module.destroy();
}
