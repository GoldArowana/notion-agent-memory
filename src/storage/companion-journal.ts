import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './transaction.js';

export const companionSchema = `
  CREATE TABLE companion_leases (media_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
  CREATE TABLE companion_appends (parent_id TEXT NOT NULL, slot TEXT NOT NULL, remote_id TEXT,
    PRIMARY KEY(parent_id,slot)) STRICT;`;

/** An ambiguous append stays reserved until its deterministic marker becomes visible in Notion. */
export class CompanionJournal {
  constructor(private readonly db: DatabaseSync) {}

  lock(id: string, owner: string): boolean {
    const now = Date.now();
    return (
      this.db
        .prepare(
          `INSERT INTO companion_leases VALUES(?,?,?) ON CONFLICT(media_id)
      DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE expires_at<=?
      OR owner=excluded.owner`,
        )
        .run(id, owner, now + 120000, now).changes === 1
    );
  }
  unlock(id: string, owner: string): void {
    this.db.prepare('DELETE FROM companion_leases WHERE media_id=? AND owner=?').run(id, owner);
  }
  begin(parent: string, slots: string[]): void {
    transaction(this.db, () => {
      const statement = this.db.prepare(
        'INSERT INTO companion_appends(parent_id,slot) VALUES(?,?) ON CONFLICT DO NOTHING',
      );
      for (const slot of slots) {
        if (!statement.run(parent, slot).changes)
          throw new Error(
            'Companion append is already recorded. Verify its marker in Notion before retrying.',
          );
      }
    });
  }
  observe(parent: string, slot: string, id: string): void {
    const result = this.db
      .prepare(
        `INSERT INTO companion_appends VALUES(?,?,?) ON CONFLICT(parent_id,slot)
      DO UPDATE SET remote_id=excluded.remote_id WHERE remote_id IS NULL OR remote_id=excluded.remote_id`,
      )
      .run(parent, slot, id);
    if (!result.changes)
      throw new Error('Companion marker belongs to a different recorded Notion block.');
  }
  forget(parent: string, slot: string, id: string | null): void {
    this.db
      .prepare('DELETE FROM companion_appends WHERE parent_id=? AND slot=? AND remote_id IS ?')
      .run(parent, slot, id);
  }
}
