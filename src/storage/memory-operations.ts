import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { OperationConflictError } from '../domain/types.js';
import { transaction } from './transaction.js';

export const memoryOperationSchema = `
  CREATE TABLE memory_operations (
    operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, source_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('ADD','MERGE_UPDATE','SUPERSEDE','NOOP')),
    target_page_id TEXT, create_id TEXT UNIQUE, update_id TEXT UNIQUE,
    plan_json TEXT, result_json TEXT, state TEXT NOT NULL CHECK(state IN ('pending','completed','failed','review'))
  ) STRICT;
  CREATE UNIQUE INDEX memory_target_fence ON memory_operations(target_page_id)
    WHERE state='pending' AND action IN ('MERGE_UPDATE','SUPERSEDE');
`;

interface Row {
  request_hash: string;
  source_id: string;
  create_id: string | null;
  update_id: string | null;
  plan_json: string | null;
  result_json: string | null;
  state: 'pending' | 'completed' | 'failed' | 'review';
}

/** A durable coordinator. Individual Notion calls use the ordinary guarded write ledger. */
export class MemoryOperations {
  constructor(private readonly db: DatabaseSync) {}

  read(id: string, hash: string, source: string) {
    const row = this.db
      .prepare('SELECT * FROM memory_operations WHERE operation_id=?')
      .get(id) as unknown as Row | undefined;
    if (row && (row.request_hash !== hash || row.source_id !== source))
      throw new OperationConflictError(
        'operation_id already belongs to a different memory request',
      );
    if (row?.state === 'failed') throw new Error(String(JSON.parse(row.result_json!)));
    return row;
  }

  reserve(
    id: string,
    hash: string,
    source: string,
    action: string,
    target: string | null,
    plan: unknown,
    check: () => void,
  ): Row {
    return transaction(this.db, () => {
      const prior = this.read(id, hash, source);
      if (prior) return prior;
      check();
      if (
        target &&
        action !== 'NOOP' &&
        this.db
          .prepare(
            `SELECT 1 FROM memory_operations WHERE target_page_id=?
        AND state='pending' AND action IN ('MERGE_UPDATE','SUPERSEDE')`,
          )
          .get(target)
      )
        throw new OperationConflictError('Another memory operation is updating this target');
      this.db
        .prepare(
          `INSERT INTO memory_operations(operation_id,request_hash,source_id,action,target_page_id,
        create_id,update_id,plan_json,state) VALUES(?,?,?,?,?,?,?,?,'pending')`,
        )
        .run(
          id,
          hash,
          source,
          action,
          target,
          action === 'SUPERSEDE' || action === 'ADD' ? randomUUID() : null,
          action === 'MERGE_UPDATE' || action === 'SUPERSEDE' ? randomUUID() : null,
          JSON.stringify(plan),
        );
      return this.read(id, hash, source)!;
    });
  }

  /** A definitively rejected child sent no mutation. Its immutable receipt remains in the ledger.
   * A pending child may already have applied and must always retain its original key. */
  child(id: string, kind: 'create' | 'update'): string {
    const column = kind === 'create' ? 'create_id' : 'update_id';
    return transaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT m.${column} AS child,w.state FROM memory_operations m
        LEFT JOIN write_operations w ON w.operation_id=m.${column} WHERE m.operation_id=?`,
        )
        .get(id);
      if (!row?.child) throw new Error('Missing memory operation step');
      if (row.state !== 'failed') return String(row.child);
      const replacement = randomUUID();
      this.db
        .prepare(
          `UPDATE memory_operations SET ${column}=? WHERE operation_id=? AND state='pending'`,
        )
        .run(replacement, id);
      return replacement;
    });
  }

  /** Release the target fence after a proven pre-dispatch conflict. Keep partial or uncertain writes resumable. */
  rejectIfUnsent(id: string, reason: string) {
    this.db
      .prepare(
        `UPDATE memory_operations SET state='failed',plan_json=NULL,result_json=?
      WHERE operation_id=? AND state='pending' AND NOT EXISTS (SELECT 1 FROM write_operations w
        WHERE w.operation_id IN (create_id,update_id) AND w.state IN ('pending','completed'))`,
      )
      .run(JSON.stringify(reason), id);
  }

  /** A confirmed replacement draft stays hidden from cognitive recall if the predecessor was edited
   * before its guarded update. Release the fence so subsequent observations can use the live belief. */
  review(id: string, result: unknown): boolean {
    return (
      this.db
        .prepare(
          `UPDATE memory_operations SET state='review',plan_json=NULL,result_json=?
      WHERE operation_id=? AND state='pending' AND action='SUPERSEDE'
      AND EXISTS (SELECT 1 FROM write_operations WHERE operation_id=create_id AND state='completed')
      AND EXISTS (SELECT 1 FROM write_operations WHERE operation_id=update_id AND state IN ('failed','completed'))`,
        )
        .run(JSON.stringify(result), id).changes === 1
    );
  }

  finish<T>(id: string, apply: () => T): T {
    return transaction(this.db, () => {
      const row = this.db
        .prepare('SELECT state,result_json FROM memory_operations WHERE operation_id=?')
        .get(id);
      if (row?.state === 'completed') return JSON.parse(String(row.result_json)) as T;
      if (row?.state !== 'pending') throw new Error('Memory operation is not pending');
      const result = apply();
      this.db
        .prepare(
          "UPDATE memory_operations SET state='completed',plan_json=NULL,result_json=? WHERE operation_id=?",
        )
        .run(JSON.stringify(result), id);
      return result;
    });
  }
}
