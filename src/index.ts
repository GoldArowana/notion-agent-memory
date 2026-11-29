#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createMcpServer } from './mcp/server.js';
import { NotionApiClient } from './notion/api-client.js';
import { KnowledgeService } from './service/knowledge-service.js';
import { SqliteStore } from './storage/sqlite-store.js';

function main() {
  const config = loadConfig();
  const store = new SqliteStore(config.cachePath);
  try {
    const api = new NotionApiClient(config);
    const service = new KnowledgeService(store, api, config);
    serveStdio(() => createMcpServer(service, config.enableWrites));
    process.once('exit', () => store.close());
  } catch (error) {
    store.close();
    throw error;
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Cannot start knowledge server');
  process.exitCode = 1;
}
