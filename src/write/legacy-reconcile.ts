#!/usr/bin/env node
import { readBoundedJson } from './input.js';
import { originForCachePath } from './origin.js';
import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { loadConfig } from '../config.js';
import { digest, MemoryError, safeError } from '../domain/model.js';
import { NotionClient } from '../notion/client.js';
import { parseEnvelope } from './protocol.js';

async function main() {
  if (process.env.MEMORY_LEGACY_RECONCILE_ONLY !== 'true')
    throw new MemoryError('CONFIG', 'Explicit legacy read-only mode is required.');
  const config = loadConfig();
  const envelope = parseEnvelope(await readBoundedJson());
  if (
    envelope.action !== 'reconcile' ||
    !config.token ||
    !config.rootId ||
    !config.dataSourceId ||
    envelope.rootId.replaceAll('-', '').toLowerCase() !==
      config.rootId.replaceAll('-', '').toLowerCase() ||
    envelope.dataSourceId.replaceAll('-', '').toLowerCase() !==
      config.dataSourceId.replaceAll('-', '').toLowerCase()
  )
    throw new MemoryError('CONFIG', 'Legacy mode only reconciles the fixed original source.');
  const stat = lstatSync(config.cachePath);
  if (originForCachePath(config.cachePath) !== envelope.originId)
    throw new MemoryError(
      'CONFLICT',
      'ORIGIN/JOURNAL_MISMATCH: legacy verification requires the original device and journal.',
    );
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new MemoryError('STORAGE', 'Original journal path is not a regular file.');
  const db = new DatabaseSync(config.cachePath, { readOnly: true });
  try {
    const binding = db.prepare("SELECT value FROM meta WHERE key='binding'").get() as
      { value: string } | undefined;
    if (binding?.value !== config.binding)
      throw new MemoryError('STORAGE', 'Original journal binding differs; do not migrate it.');
    const row = db
      .prepare('SELECT hash,state,result FROM operations WHERE id=?')
      .get(envelope.request.operationId) as
      { hash: string; state: string; result: string | null } | undefined;
    if (!row || row.hash !== digest(envelope.request))
      throw new MemoryError('CONFLICT', 'Original journal operation/hash does not match.');
    const source = new NotionClient({
      token: config.token,
      rootId: config.rootId,
      dataSourceId: config.dataSourceId,
    });
    let current: unknown = null;
    let error: unknown = null;
    try {
      current = await source.reconcile(envelope.request, AbortSignal.timeout(110000));
    } catch (value) {
      error = safeError(value);
    }
    process.stdout.write(
      JSON.stringify({
        ok: !!current,
        mode: 'legacy-reconcile-only',
        journalUnchanged: true,
        originalHash: row.hash,
        journalState: row.state,
        historicalReceipt: row.result ? JSON.parse(row.result) : null,
        currentVerified: !!current,
        result: current,
        error,
      }) + '\n',
    );
  } finally {
    db.close();
  }
}
main().catch((error) => {
  process.stdout.write(
    JSON.stringify({ ok: false, mode: 'legacy-reconcile-only', error: safeError(error) }) + '\n',
  );
  process.exitCode = 1;
});
