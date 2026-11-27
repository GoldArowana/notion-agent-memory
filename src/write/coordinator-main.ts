#!/usr/bin/env node
import { readBoundedJson } from './input.js';
import { dirname, join } from 'node:path';
import { loadConfig } from '../config.js';
import { safeError, MemoryError, digest } from '../domain/model.js';
import { Store } from '../local-store/store.js';
import { NotionClient } from '../notion/client.js';
import { acquireOsLease } from './os-lock.js';
import { RequestArchive } from './request-archive.js';
import { parseEnvelope } from './protocol.js';
import { authorityAction } from './authority.js';

async function main() {
  const envelope = parseEnvelope(await readBoundedJson());
  const base = {
    protocol: 1,
    originId: envelope.originId,
    nonce: envelope.nonce,
    authorityId: envelope.authorityId,
    rootId: envelope.rootId,
    dataSourceId: envelope.dataSourceId,
    action: envelope.action,
    requestHash: digest(envelope.request),
  };
  const execution = { mutationStarted: false };
  try {
    if (envelope.expiresAt <= Date.now() || envelope.expiresAt > Date.now() + 120000)
      throw new MemoryError('CANCELLED', 'Authority request deadline expired or invalid.');
    const signal = AbortSignal.timeout(envelope.expiresAt - Date.now());
    const config = loadConfig();
    if (!config.token || !config.rootId || !config.dataSourceId || config.cachePath === ':memory:')
      throw new MemoryError(
        'CONFIG',
        'Authority requires configured fixed source and a durable journal.',
      );
    const lease = await acquireOsLease(config.cachePath + '.authority-flock', signal);
    try {
      if (signal.aborted)
        throw new MemoryError('CANCELLED', 'Authority request expired while queued.');
      const store = new Store(config.cachePath, config.binding, lease);
      try {
        const source = new NotionClient({
          token: config.token,
          rootId: config.rootId,
          dataSourceId: config.dataSourceId,
          writeEncoding: 'raw-markdown-v1',
        });
        const archive = new RequestArchive(join(dirname(config.cachePath), 'requests'));
        const result = await authorityAction(
          envelope,
          config,
          store,
          source,
          archive,
          signal,
          execution,
        );
        process.stdout.write(JSON.stringify({ ...base, ok: true, result }) + '\n');
      } finally {
        store.close();
      }
    } finally {
      lease.release();
    }
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        ...base,
        ok: false,
        error: { ...safeError(error), mutationStarted: execution.mutationStarted },
      }) + '\n',
    );
  }
}
main().catch((error) => {
  process.stderr.write(JSON.stringify({ error: safeError(error) }) + '\n');
  process.exitCode = 1;
});
