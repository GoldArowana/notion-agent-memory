import { digest, MemoryError, normalizedId } from '../domain/model.js';
import type { Config } from '../config.js';
import { Store } from '../local-store/store.js';
import { NotionClient } from '../notion/client.js';
import { Reader } from '../read/service.js';
import { Writer } from './service.js';
import { RequestArchive } from './request-archive.js';
import type { Envelope } from './protocol.js';

export async function authorityAction(
  envelope: Envelope,
  config: Config,
  store: Store,
  source: NotionClient,
  archive: RequestArchive,
  signal: AbortSignal,
  execution = { mutationStarted: false },
) {
  if (
    !config.writes ||
    !config.writerAuthorityId ||
    config.writerCommand ||
    envelope.authorityId !== config.writerAuthorityId ||
    normalizedId(envelope.rootId) !== normalizedId(config.rootId ?? '') ||
    normalizedId(envelope.dataSourceId) !== normalizedId(config.dataSourceId ?? '')
  )
    throw new MemoryError('CONFIG', 'Writer authority source or role binding does not match.');
  const request = envelope.request;
  const existing = store.operation(request.operationId);
  const prepared = store.authorityRequest(request.operationId);
  const originalOrigin = prepared?.originId ?? archive.origin(request.operationId);
  if ((originalOrigin && originalOrigin !== envelope.originId) || (existing && !originalOrigin))
    throw new MemoryError(
      'CONFLICT',
      'ORIGIN/JOURNAL_MISMATCH: operation belongs to a different original device/client/instance.',
    );
  if (existing && existing.hash !== digest(request))
    throw new MemoryError('CONFLICT', 'Authority operation_id has different content.');
  // Terminal journal states must be checked before any recovery or dispatch.
  // Inspect remains read-only diagnostic access, including damaged receipts.
  if (envelope.action !== 'inspect') {
    if (existing?.state === 'rejected') {
      if (!existing.rejection)
        throw new MemoryError('STORAGE', 'Authority rejection receipt is missing.', false);
      throw new MemoryError(existing.rejection.code, existing.rejection.message, false);
    }
    if (existing?.state === 'complete' && !existing.result)
      throw new MemoryError('STORAGE', 'Authority completed receipt is missing.', false);
  }
  if (prepared) {
    // Restore the compatibility archive from the committed original payload only.
    // No Notion mutation is dispatched by restoring this local derivative.
    archive.save(prepared.request, prepared.originId);
  } else if (originalOrigin && digest(archive.read(request.operationId)) !== digest(request))
    throw new MemoryError('CONFLICT', 'Archived operation_id has different original content.');
  const receipt = (result: import('../domain/model.js').WriteResult) => ({
    ...result,
    coordinatorReceipt: {
      authorityId: config.writerAuthorityId!,
      originId: envelope.originId,
      operationId: request.operationId,
      requestHash: digest(request),
      committedRevision: result.revision,
      currentContentVerified: false as const,
    },
  });
  if (envelope.action === 'reconcile') {
    if (existing?.state === 'complete' && existing.result) return receipt(existing.result);
    const result = await source.reconcile(request, signal);
    if (result && existing) {
      const committed = receipt(result);
      store.complete(request.operationId, committed);
      return committed;
    }
    return result; // Unknown authority operation never adopts/replays a legacy journal.
  }
  if (envelope.action === 'inspect' || envelope.action === 'finalize') {
    const original = archive.read(request.operationId);
    if (!original || digest(original) !== digest(request))
      throw new MemoryError(
        'CONFIG',
        'Recovery requires the original authority archive and journal entry; legacy operations are read-only.',
      );
    if (envelope.action === 'inspect') {
      const local = {
        journalState: existing?.state ?? 'archive-only',
        requestHash: digest(original),
        recoveryRequired: !existing,
      };
      try {
        const inspection = await source.inspectPending(original, signal);
        return { ...local, ...inspection, ...(!existing ? { canFinalize: false } : {}) };
      } catch (error) {
        if (existing) throw error;
        return {
          ...local,
          canFinalize: false,
          pendingRevision: null,
          inspectionError: error instanceof MemoryError ? error.code : 'INCOMPLETE',
        };
      }
    }
    if (!existing)
      throw new MemoryError(
        'CONFIG',
        'Archive-only recovery requires explicit operator provenance verification; no automatic replay or finalization.',
      );
    if (existing.state === 'complete' && existing.result) return receipt(existing.result);
    if (!envelope.pendingRevision)
      throw new MemoryError('INVALID_INPUT', 'Explicit pendingRevision is required.');
    execution.mutationStarted = true;
    const result = await source.finalizePending(original, envelope.pendingRevision, signal);
    const committed = receipt(result);
    store.complete(request.operationId, committed);
    return committed;
  }
  if (!existing && request.kind !== 'create') {
    for (const unresolved of store.unresolvedOperations()) {
      const original = archive.read(unresolved.id);
      if (!original || digest(original) !== unresolved.hash)
        throw new MemoryError('STORAGE', 'Unresolved authority archive is missing or differs.');
      const target = await source.operationTarget(original, signal);
      if (!target || normalizedId(target) !== normalizedId(request.id)) continue;
      let committed = null;
      try {
        committed = await source.reconcile(original, signal);
      } catch {
        /* Never replay. */
      }
      if (!committed)
        throw new MemoryError(
          'CONFLICT',
          'An earlier authority operation on this page is unresolved; inspect its original ID before a new write.',
        );
      store.complete(original.operationId, committed);
    }
  }
  if (!existing && originalOrigin)
    throw new MemoryError(
      'UNCERTAIN',
      'Original archive has no journal row; use read-only inspect and explicit operator recovery. Never replay.',
    );
  if (!existing) {
    await source.preflight(request, signal);
    if (await source.reconcile(request, signal))
      throw new MemoryError(
        'CONFLICT',
        'ORIGIN/JOURNAL_MISMATCH: an unknown authority operation already exists in Notion; use the original legacy journal for read-only verification.',
      );
  }
  const reader = new Reader(store, source, config.ttlMs);
  const writer = new Writer(store, reader, source, (original) => {
    store.prepareAuthority(original, envelope.originId);
    archive.save(original, envelope.originId);
  });
  try {
    execution.mutationStarted = true;
    const result = receipt(await writer.write(request, signal));
    store.complete(request.operationId, result);
    return result;
  } finally {
    await writer.quiesce();
    await reader.quiesce();
  }
}
