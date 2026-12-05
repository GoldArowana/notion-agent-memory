#!/usr/bin/env node
import { main } from './cli/router.js';

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Knowledge server error');
  process.exitCode = 1;
});
