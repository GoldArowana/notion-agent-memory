#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.js';
import { loadConfig } from './config.js';
import { App } from './app.js';
import { safeError } from './domain/model.js';

async function main() {
  const app = new App(loadConfig());
  if (process.argv[2] === '--rebuild-cache') {
    try {
      app.requireReader().store.rebuild();
      console.error(
        'Cache cleared; operation journal preserved. Next read requires a successful refresh.',
      );
    } finally {
      await app.close();
    }
    return;
  }
  if (process.argv.length > 2) {
    await app.close();
    throw new Error('Unsupported arguments');
  }
  const handle = serveStdio(() => createServer(app));
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      await app.close();
      await handle.close();
    } catch {
      console.error('Shutdown could not finish cleanly.');
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => {
    void close();
  });
  process.once('SIGTERM', () => {
    void close();
  });
  process.stdin.once('end', () => {
    void close();
  });
}
main().catch((error) => {
  console.error(JSON.stringify({ error: safeError(error) }));
  process.exitCode = 1;
});
