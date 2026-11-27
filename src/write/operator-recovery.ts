// Private operator API, deliberately absent from RPC v1 and the seven MCP tools.
// It never sends a mutation. Evidence is an operator attestation, not inferred
// from a missing Notion page, and is retained atomically in the original journal.
import { digest, MemoryError } from '../domain/model.js';
import type { WriteRequest } from '../domain/model.js';
import type { Store } from '../local-store/store.js';
import type { RequestArchive } from './request-archive.js';

export const archiveOnlyOrdering = {
  sourceCommit: '612104d',
  authoritySha256: 'b8e63126102e749f141afed7d2559ecef3acfd2754621c0d5f695c76fbb77c64',
  writerSha256: '5070098e67b34c1082bdcec65c89bee90c015218da6dda67728d8ddfe1988438',
  archiveSha256: '1c10ae5891ddee2db79f145faea87e703aa8de59b1fe6099ca0a42e54cf6697f',
  ordering: 'archive-fsync-before-journal-begin-before-mutation',
} as const;

export interface ArchiveOnlyEvidence {
  reviewedBy: string;
  reviewedAt: string;
  originalDeviceClientInstanceJournalVerified: true;
  journalContinuityAndNoRowDeletionVerified: true;
  sourceOrdering: typeof archiveOnlyOrdering;
  archiveFileHash: string;
  requestHash: string;
  originId: string;
  journalBinding: string;
}

export function recoverArchiveOnly(
  store: Store,
  archive: RequestArchive,
  request: WriteRequest,
  originId: string,
  binding: string,
  evidence: ArchiveOnlyEvidence,
): { journalState: 'uncertain'; replayAllowed: false } {
  store.assertAuthorityRecoveryContext(binding);
  if (store.operation(request.operationId) || store.authorityRequest(request.operationId))
    throw new MemoryError(
      'CONFLICT',
      'Only an archive-only operation can use this recovery; existing operations stay in their original state.',
    );
  const original = archive.read(request.operationId);
  if (
    !original ||
    digest(original) !== digest(request) ||
    archive.origin(request.operationId) !== originId
  )
    throw new MemoryError('CONFLICT', 'Original archive payload or journal origin differs.');
  if (
    !evidence ||
    !evidence.reviewedBy?.trim() ||
    !Number.isFinite(Date.parse(evidence.reviewedAt)) ||
    evidence.originalDeviceClientInstanceJournalVerified !== true ||
    evidence.journalContinuityAndNoRowDeletionVerified !== true ||
    digest(evidence.sourceOrdering) !== digest(archiveOnlyOrdering) ||
    evidence.archiveFileHash !== archive.fingerprint(request.operationId) ||
    evidence.requestHash !== digest(original) ||
    evidence.originId !== originId ||
    evidence.journalBinding !== binding
  )
    throw new MemoryError(
      'CONFLICT',
      'Explicit original-source ordering and journal-continuity evidence is required. Notion absence is not evidence for replay.',
    );
  store.prepareAuthority(original, originId, 'uncertain', evidence);
  return { journalState: 'uncertain', replayAllowed: false };
}
