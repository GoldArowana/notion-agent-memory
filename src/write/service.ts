import { digest, MemoryError, checkSignal } from '../domain/model.js';
import type { WriteRequest, WriteSource, WriteResult } from '../domain/model.js';
import { Store } from '../local-store/store.js';
import { Reader } from '../read/service.js';
export class Writer {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly store: Store,
    private readonly reader: Reader,
    private readonly source: WriteSource,
    private readonly prepare?: (request: WriteRequest) => void,
  ) {}
  write(request: WriteRequest, signal?: AbortSignal): Promise<WriteResult> {
    const run = this.queue.then(() => this.run(request, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async run(request: WriteRequest, signal?: AbortSignal): Promise<WriteResult> {
    checkSignal(signal);
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120000)]);
    const hash = digest(request);
    const existing = this.store.operation(request.operationId);
    if (existing && existing.hash !== hash)
      throw new MemoryError('CONFLICT', 'operation_id already belongs to a different request.');
    if (existing?.state === 'complete') {
      if (!existing.result)
        throw new MemoryError('STORAGE', 'Completed operation receipt is missing.', false);
      return existing.result;
    }
    if (existing?.state === 'rejected') {
      if (!existing.rejection)
        throw new MemoryError('STORAGE', 'Operation rejection receipt is missing.', false);
      throw new MemoryError(existing.rejection.code, existing.rejection.message, false);
    }
    const prior = await this.source.reconcile(request, bounded);
    if (prior) {
      if (!existing && this.source.requiresOriginalJournalForLegacy && !prior.coordinatorReceipt)
        throw new MemoryError(
          'CONFLICT',
          'ORIGIN/JOURNAL_MISMATCH: legacy operation is not in this original journal; use explicit read-only legacy reconciliation.',
          false,
        );
      if (!existing) this.begin(request, hash);
      this.store.complete(request.operationId, prior);
      this.reader.invalidate();
      return prior;
    }
    if (existing)
      throw new MemoryError(
        'UNCERTAIN',
        'Earlier operation is unresolved; no automatic replay. Inspect Notion before using a new operation_id.',
      );
    this.begin(request, hash);
    this.reader.beginWrite();
    try {
      const result = await this.source.execute(request, bounded);
      this.store.complete(request.operationId, result);
      return result;
    } catch (error) {
      if (
        error instanceof MemoryError &&
        error.mutationStarted === false &&
        ['CONFLICT', 'ACCESS', 'CONFIG', 'INVALID_INPUT'].includes(error.code)
      ) {
        this.store.reject(request.operationId, { code: error.code, message: error.message });
        throw error;
      }
      this.store.uncertain(request.operationId);
      // Verification is deliberately independent of client cancellation; it never replays a mutation.
      const result = await this.source
        .reconcile(request, AbortSignal.timeout(15000))
        .catch(() => null);
      if (result) {
        this.store.complete(request.operationId, result);
        return result;
      }
      if (error instanceof MemoryError && ['CONFLICT', 'ACCESS', 'CONFIG'].includes(error.code))
        throw error;
      throw new MemoryError(
        'UNCERTAIN',
        'Write may have reached Notion. Reuse operation_id to reconcile; do not blindly retry with a new ID.',
      );
    } finally {
      this.reader.endWrite();
    }
  }
  async quiesce(): Promise<void> {
    await this.queue;
  }
  private begin(request: WriteRequest, hash: string): void {
    if (this.prepare) this.prepare(request);
    else this.store.begin(request.operationId, hash);
  }
}
