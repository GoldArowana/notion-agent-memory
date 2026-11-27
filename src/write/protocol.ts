import { z } from 'zod';
import { idSchema, inputSchema, digest, MemoryError } from '../domain/model.js';
import type { WriteRequest, WriteResult, ErrorCode } from '../domain/model.js';
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create'), operationId: idSchema, input: inputSchema }).strict(),
  z
    .object({
      kind: z.literal('revise'),
      operationId: idSchema,
      id: idSchema,
      expectedRevision: revision,
      input: inputSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('archive'),
      operationId: idSchema,
      id: idSchema,
      expectedRevision: revision,
    })
    .strict(),
]);
export const envelopeSchema = z
  .object({
    originId: revision,
    protocol: z.literal(1),
    nonce: idSchema,
    rootId: idSchema,
    dataSourceId: idSchema,
    authorityId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
    action: z.enum(['execute', 'reconcile', 'inspect', 'finalize']),
    expiresAt: z.number().int(),
    request: requestSchema,
    pendingRevision: revision.optional(),
  })
  .strict();
export type Envelope = z.infer<typeof envelopeSchema>;
export function parseEnvelope(value: unknown): Envelope {
  const parsed = envelopeSchema.safeParse(value);
  if (!parsed.success || digest((value as any)?.request) !== digest(parsed.data.request))
    throw new MemoryError('INVALID_INPUT', 'Invalid or noncanonical authority request.');
  return parsed.data;
}
export interface Reply {
  originId: string;
  protocol: 1;
  nonce: string;
  authorityId: string;
  rootId: string;
  dataSourceId: string;
  action: Envelope['action'];
  requestHash: string;
  ok: boolean;
  result?: WriteResult | null | Record<string, unknown>;
  error?: { code: ErrorCode; message: string; mutationStarted?: boolean };
}
export function requestHash(request: WriteRequest): string {
  return digest(request);
}
