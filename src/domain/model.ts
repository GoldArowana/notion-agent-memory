import { z } from 'zod';
import { createHash } from 'node:crypto';

export const idSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i);
export const inputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    kind: z.enum(['fact', 'inference']),
    scope: z.string().trim().min(1).max(100),
    tags: z.array(z.string().trim().min(1).max(50)).max(20),
    source: z.string().max(1000),
    markdown: z.string().min(1).max(50000),
  })
  .strict();
export type MemoryInput = z.infer<typeof inputSchema>;
export interface Memory extends MemoryInput {
  id: string;
  revision: string;
  updatedAt: string;
  contentEncoding?: 'raw-markdown-v1' | 'raw-markdown-v2' | 'legacy-markdown';
}
export type ErrorCode =
  | 'CONFIG'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'ACCESS'
  | 'REMOTE'
  | 'INCOMPLETE'
  | 'CONFLICT'
  | 'UNCERTAIN'
  | 'CANCELLED'
  | 'STORAGE';
export class MemoryError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly mutationStarted?: boolean,
  ) {
    super(message);
    this.name = 'MemoryError';
  }
}
export function safeError(error: unknown): {
  code: ErrorCode;
  message: string;
} {
  if (error instanceof MemoryError) return { code: error.code, message: error.message };
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
    return { code: 'CANCELLED', message: 'Operation cancelled or timed out.' };
  return {
    code: 'REMOTE',
    message: 'Operation failed; no remote response or credentials are logged.',
  };
}
export function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MemoryError('CANCELLED', 'Operation cancelled.');
}
export function digest(value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
          : item,
      ),
    )
    .digest('hex');
}
export function normalizedId(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}
export interface SnapshotSource {
  snapshot(previous: Memory[], signal: AbortSignal): Promise<Memory[]>;
  snapshotDiagnostics?(): SnapshotDiagnostics;
}
export interface QuarantinedMemory {
  id: string;
  reason: 'pending-operation' | 'unsupported-content';
  operationId: string | null;
  requestHash: string | null;
}
export interface SnapshotDiagnostics {
  coverage: 'validated-active-only';
  quarantined: QuarantinedMemory[];
}
export interface WriteRequest {
  operationId: string;
  kind: 'create' | 'revise' | 'archive';
  id?: string;
  expectedRevision?: string;
  input?: MemoryInput;
}
export interface WriteResult {
  coordinatorReceipt?: {
    originId: string;
    authorityId: string;
    operationId: string;
    requestHash: string;
    committedRevision: string;
    currentContentVerified: false;
  };
  id: string;
  revision: string;
  archived: boolean;
  verification?: {
    exact: false;
    mode:
      | 'notion-v1-block-normalization'
      | 'notion-v1-literal-path-protection'
      | 'notion-v1-technical-literal-protection';
    normalizedFields: ['markdown'];
    normalization: string[];
    codeWhitespacePreserved: true;
    warning: string;
  };
}
export interface WriteSource {
  readonly requiresOriginalJournalForLegacy?: boolean;
  execute(request: WriteRequest, signal: AbortSignal): Promise<WriteResult>;
  reconcile(request: WriteRequest, signal: AbortSignal): Promise<WriteResult | null>;
}
