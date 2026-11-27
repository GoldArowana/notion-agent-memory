import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, lstatSync, realpathSync, fstatSync, existsSync } from 'node:fs';
import type { OsLease } from '../write/os-lock.js';
import { dirname, basename, join } from 'node:path';
import { digest, MemoryError, normalizedId } from '../domain/model.js';
import type {
  Memory,
  WriteRequest,
  WriteResult,
  SnapshotDiagnostics,
  ErrorCode,
} from '../domain/model.js';
import { tokens, matchQuery } from './tokenize.js';

export interface CacheStatus {
  lastSuccessfulRefresh: number | null;
  snapshotVersion: number;
  invalidated: boolean;
  error: string | null;
  coverage: 'validated-active-only';
  quarantined: SnapshotDiagnostics['quarantined'];
  degraded: boolean;
}
export interface Operation {
  hash: string;
  state: 'pending' | 'uncertain' | 'complete' | 'rejected';
  result: WriteResult | null;
  rejection: { code: ErrorCode; message: string } | null;
}
export class Store {
  private readonly db: DatabaseSync;
  private readonly ownerLease: DatabaseSync | undefined;
  private closed = false;
  private readonly authorityLease: OsLease | undefined;
  constructor(path: string, binding: string, osLease?: OsLease) {
    this.authorityLease = osLease;
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      path = join(realpathSync(dirname(path)), basename(path));
      try {
        const file = lstatSync(path);
        if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)
          throw new MemoryError(
            'STORAGE',
            'Cache must be a regular file without symbolic or hard links.',
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (osLease) {
      const stat = fstatSync(osLease.fd);
      const named = lstatSync(`${path}.authority-flock`);
      if (
        process.platform !== 'linux' ||
        !stat.isFile() ||
        stat.ino !== named.ino ||
        stat.dev !== named.dev ||
        stat.nlink !== 1 ||
        stat.mode & 0o077 ||
        existsSync(`${path}.lock`)
      )
        throw new MemoryError(
          'STORAGE',
          'Authority requires its live private OS lease and no legacy directory owner.',
        );
    }
    if (path !== ':memory:' && existsSync(`${path}.lock`))
      throw new MemoryError(
        'STORAGE',
        'Legacy directory owner exists; do not remove it or move the original journal. Use the explicit legacy read-only reconciliation entry.',
      );
    let lease: DatabaseSync | undefined;
    if (path !== ':memory:' && !osLease) {
      const leasePath = `${path}.owner.sqlite`;
      try {
        try {
          const stat = lstatSync(leasePath);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
            throw new MemoryError('STORAGE', 'Owner lease must be a regular file without links.');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        lease = new DatabaseSync(leasePath, { timeout: 0 });
        chmodSync(leasePath, 0o600);
        const tables = lease.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
        if (tables.some((row) => row.name !== 'ownership'))
          throw new MemoryError('STORAGE', 'Unrecognized owner lease file.');
        lease.exec(
          'PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS ownership (version INTEGER NOT NULL); BEGIN EXCLUSIVE;',
        );
      } catch {
        lease?.close();
        throw new MemoryError(
          'STORAGE',
          'Cache owner lease is unavailable or held by another process. Never delete the lease or original journal.',
        );
      }
    }
    this.ownerLease = lease;
    let opened: DatabaseSync | undefined;
    try {
      opened = new DatabaseSync(path, { timeout: 5000 });
      this.db = opened;
      if (path !== ':memory:') chmodSync(path, 0o600);
      const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version.user_version > 1)
        throw new MemoryError(
          'STORAGE',
          'Cache schema is newer than this program; use a compatible version.',
        );
      if (
        version.user_version === 0 &&
        this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length
      )
        throw new MemoryError(
          'STORAGE',
          'Refusing to initialize a non-empty unrecognized SQLite file.',
        );
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(id UNINDEXED, title, tags, body, tokenize='unicode61');
        CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, hash TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
        CREATE TABLE IF NOT EXISTS authority_requests(id TEXT PRIMARY KEY REFERENCES operations(id), origin TEXT NOT NULL, hash TEXT NOT NULL, payload TEXT NOT NULL);
        PRAGMA user_version=1; COMMIT;`);
      const old = this.meta('binding');
      if (old && old !== binding)
        throw new MemoryError(
          'STORAGE',
          'Cache belongs to a different source or credential. Select a separate cache path.',
        );
      this.setMeta('binding', binding);
    } catch (error) {
      opened?.close();
      this.ownerLease?.close();
      throw error;
    }
  }
  private meta(key: string): string | null {
    return (
      (
        this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as
          { value: string } | undefined
      )?.value ?? null
    );
  }
  private setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }
  status(): CacheStatus {
    const diagnostics = this.meta('snapshot-diagnostics');
    const quarantined = diagnostics
      ? (JSON.parse(diagnostics) as SnapshotDiagnostics).quarantined
      : [];
    return {
      coverage: 'validated-active-only',
      quarantined,
      degraded: quarantined.length > 0,
      lastSuccessfulRefresh:
        this.meta('refreshed') === null ? null : Number(this.meta('refreshed')),
      snapshotVersion: Number(this.meta('version') ?? 0),
      invalidated: this.meta('invalidated') !== 'false',
      error: this.meta('error'),
    };
  }
  all(): Memory[] {
    return this.db
      .prepare('SELECT payload FROM memories ORDER BY id')
      .all()
      .map((r) => JSON.parse(String(r.payload)) as Memory);
  }
  get(id: string): Memory | null {
    const row = this.db.prepare('SELECT payload FROM memories WHERE id=?').get(normalizedId(id));
    return row ? (JSON.parse(String(row.payload)) as Memory) : null;
  }
  publish(
    memories: Memory[],
    now: number,
    diagnostics: SnapshotDiagnostics = { coverage: 'validated-active-only', quarantined: [] },
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memories; DELETE FROM search_index;');
      const insert = this.db.prepare('INSERT INTO memories VALUES(?,?)');
      const index = this.db.prepare('INSERT INTO search_index VALUES(?,?,?,?)');
      for (const memory of memories) {
        insert.run(normalizedId(memory.id), JSON.stringify(memory));
        index.run(
          normalizedId(memory.id),
          tokens(memory.title).join(' '),
          tokens(memory.tags.join(' ')).join(' '),
          tokens(memory.markdown).join(' '),
        );
      }
      this.setMeta('refreshed', String(now));
      this.setMeta('version', String(this.status().snapshotVersion + 1));
      this.setMeta('invalidated', 'false');
      this.setMeta('snapshot-diagnostics', JSON.stringify(diagnostics));
      this.db.prepare('DELETE FROM meta WHERE key=?').run('error');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  invalidate(): void {
    this.setMeta('invalidated', 'true');
  }
  failure(code: string): void {
    this.setMeta('error', code);
    this.invalidate();
  }
  search(query: string, limit: number, scope?: string): Memory[] {
    const match = matchQuery(query);
    if (!match) return [];
    return this.db
      .prepare(
        `SELECT m.payload FROM search_index s JOIN memories m ON m.id=s.id
      WHERE search_index MATCH ? AND (? IS NULL OR json_extract(m.payload,'$.scope')=?)
      ORDER BY bm25(search_index,0,8,5,1), m.id LIMIT ?`,
      )
      .all(match, scope ?? null, scope ?? null, limit)
      .map((r) => JSON.parse(String(r.payload)) as Memory);
  }
  operation(id: string): Operation | null {
    const row = this.db.prepare('SELECT hash,state,result FROM operations WHERE id=?').get(id);
    return row
      ? {
          hash: String(row.hash),
          state: row.state as Operation['state'],
          result:
            row.result && row.state !== 'rejected'
              ? (JSON.parse(String(row.result)) as WriteResult)
              : null,
          rejection: row.result && row.state === 'rejected' ? JSON.parse(String(row.result)) : null,
        }
      : null;
  }
  unresolvedOperations(): { id: string; hash: string }[] {
    const rows = this.db
      .prepare("SELECT id,hash FROM operations WHERE state IN ('pending','uncertain') LIMIT 1001")
      .all();
    if (rows.length > 1000)
      throw new MemoryError(
        'STORAGE',
        'Authority has too many unresolved operations; inspect before new writes.',
      );
    return rows.map((row) => ({ id: String(row.id), hash: String(row.hash) }));
  }
  begin(id: string, hash: string): void {
    this.db.prepare('INSERT INTO operations VALUES(?,?,?,NULL)').run(id, hash, 'pending');
  }
  authorityRequest(id: string): { request: WriteRequest; originId: string } | null {
    const row = this.db
      .prepare('SELECT origin,hash,payload FROM authority_requests WHERE id=?')
      .get(id);
    if (!row) return null;
    const request = JSON.parse(String(row.payload)) as WriteRequest;
    const operation = this.operation(id);
    if (
      request.operationId !== id ||
      digest(request) !== row.hash ||
      operation?.hash !== row.hash ||
      !/^[a-f0-9]{64}$/.test(String(row.origin))
    )
      throw new MemoryError('STORAGE', 'Atomic authority request integrity check failed.');
    return { request, originId: String(row.origin) };
  }
  // Additive schema-1 extension: old runtimes retain the pending row and fail closed.
  // Only the invocation that successfully inserts this transaction may dispatch.
  prepareAuthority(
    request: WriteRequest,
    originId: string,
    state: 'pending' | 'uncertain' = 'pending',
    recoveryEvidence?: unknown,
  ): void {
    if (!/^[a-f0-9]{64}$/.test(originId))
      throw new MemoryError('INVALID_INPUT', 'Stable original journal identity is required.');
    if (this.operation(request.operationId))
      throw new MemoryError(
        'CONFLICT',
        'Authority operation is already journaled; never prepare it again.',
      );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hash = digest(request);
      this.db
        .prepare('INSERT INTO operations VALUES(?,?,?,NULL)')
        .run(request.operationId, hash, state);
      this.db
        .prepare('INSERT INTO authority_requests VALUES(?,?,?,?)')
        .run(request.operationId, originId, hash, JSON.stringify(request));
      if (recoveryEvidence)
        this.setMeta('authority-recovery:' + request.operationId, JSON.stringify(recoveryEvidence));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  assertAuthorityRecoveryContext(binding: string): void {
    if (this.closed || !this.authorityLease || this.meta('binding') !== binding)
      throw new MemoryError(
        'STORAGE',
        'Operator recovery requires the original bound authority journal and live flock.',
      );
    fstatSync(this.authorityLease.fd);
  }
  uncertain(id: string): void {
    this.db.prepare("UPDATE operations SET state='uncertain' WHERE id=?").run(id);
  }
  reject(id: string, error: { code: ErrorCode; message: string }): void {
    this.db
      .prepare("UPDATE operations SET state='rejected', result=? WHERE id=?")
      .run(JSON.stringify(error), id);
  }
  complete(id: string, result: WriteResult): void {
    this.db
      .prepare("UPDATE operations SET state='complete', result=? WHERE id=?")
      .run(JSON.stringify(result), id);
  }
  rebuild(): void {
    // Keep operation journal: rebuilding must never enable duplicate writes.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memories; DELETE FROM search_index;');
      this.invalidate();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    this.ownerLease?.close();
  }
}
