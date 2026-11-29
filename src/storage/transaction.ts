import type { DatabaseSync } from 'node:sqlite';

export function transaction<T>(
  db: DatabaseSync,
  work: () => T,
  mode: 'read' | 'write' = 'write',
): T {
  db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
