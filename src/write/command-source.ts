import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MemoryError, normalizedId, digest, checkSignal, idSchema } from '../domain/model.js';
import type { WriteRequest, WriteResult, WriteSource } from '../domain/model.js';
import type { Envelope, Reply } from './protocol.js';
import { parseEnvelope } from './protocol.js';

export interface CoordinatorOptions {
  originId: string;
  command: string[];
  authorityId: string;
  rootId: string;
  dataSourceId: string;
}
export class CommandWriteSource implements WriteSource {
  readonly requiresOriginalJournalForLegacy = true;
  constructor(private readonly options: CoordinatorOptions) {}
  private async call(
    action: 'execute' | 'reconcile',
    request: WriteRequest,
    signal: AbortSignal,
  ): Promise<WriteResult | null> {
    checkSignal(signal);
    const envelope: Envelope = parseEnvelope({
      protocol: 1,
      originId: this.options.originId,
      nonce: randomUUID(),
      authorityId: this.options.authorityId,
      rootId: this.options.rootId,
      dataSourceId: this.options.dataSourceId,
      action,
      expiresAt: Date.now() + 110000,
      request,
    });
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.options.command[0]!, this.options.command.slice(1), {
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      });
      const parts: Buffer[] = [];
      let length = 0;
      let settled = false;
      const finish = (error?: unknown, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) {
          child.kill('SIGKILL');
          reject(error);
        } else resolve(value!);
      };
      const failure = () =>
        new MemoryError(
          action === 'execute' ? 'UNCERTAIN' : 'REMOTE',
          'Writer authority response was not confirmed; use the original journal and operation_id for read-only reconciliation.',
        );
      const abort = () => finish(failure());
      const timer = setTimeout(abort, 120000);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      child.once('error', () => finish(failure()));
      child.stdin.on('error', () => finish(failure()));
      child.stdout.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 256 * 1024) return finish(failure());
        parts.push(chunk);
      });
      child.once('close', (code) =>
        code === 0 ? finish(undefined, Buffer.concat(parts).toString('utf8')) : finish(failure()),
      );
      child.stdin.end(JSON.stringify(envelope));
      if (signal.aborted) abort();
    });
    let reply: Reply;
    try {
      reply = JSON.parse(output);
    } catch {
      throw new MemoryError(
        action === 'execute' ? 'UNCERTAIN' : 'REMOTE',
        'Invalid authority response.',
      );
    }
    if (
      !reply ||
      typeof reply !== 'object' ||
      typeof reply.ok !== 'boolean' ||
      reply.protocol !== 1 ||
      reply.originId !== envelope.originId ||
      reply.nonce !== envelope.nonce ||
      reply.action !== action ||
      reply.authorityId !== envelope.authorityId ||
      reply.requestHash !== digest(request) ||
      normalizedId(reply.rootId ?? '') !== normalizedId(envelope.rootId) ||
      normalizedId(reply.dataSourceId ?? '') !== normalizedId(envelope.dataSourceId)
    )
      throw new MemoryError(
        action === 'execute' ? 'UNCERTAIN' : 'REMOTE',
        'Authority response binding does not match the original request.',
      );
    if (!reply.ok) {
      const code = reply.error?.code;
      const allowed = [
        'CONFIG',
        'INVALID_INPUT',
        'NOT_FOUND',
        'ACCESS',
        'REMOTE',
        'INCOMPLETE',
        'CONFLICT',
        'UNCERTAIN',
        'CANCELLED',
        'STORAGE',
      ];
      if (!code || !allowed.includes(code) || typeof reply.error?.message !== 'string')
        throw new MemoryError('REMOTE', 'Unsupported authority failure.');
      throw new MemoryError(
        code,
        reply.error!.message,
        reply.error!.mutationStarted === false ? false : undefined,
      );
    }
    if (reply.result === null && action === 'reconcile') return null;
    const result = reply.result as WriteResult;
    if (
      !result ||
      !idSchema.safeParse(result.id).success ||
      !/^[a-f0-9]{64}$/.test(result.revision) ||
      typeof result.archived !== 'boolean'
    )
      throw new MemoryError(
        action === 'execute' ? 'UNCERTAIN' : 'REMOTE',
        'Authority returned an invalid write receipt.',
      );
    const committed = result.coordinatorReceipt;
    if (
      (action === 'execute' && !committed) ||
      (committed &&
        (committed.originId !== envelope.originId ||
          committed.authorityId !== envelope.authorityId ||
          committed.operationId !== request.operationId ||
          committed.requestHash !== digest(request) ||
          committed.committedRevision !== result.revision ||
          committed.currentContentVerified !== false))
    )
      throw new MemoryError(
        action === 'execute' ? 'UNCERTAIN' : 'REMOTE',
        'Authority committed receipt does not match the original operation and journal.',
      );
    return result;
  }
  execute(request: WriteRequest, signal: AbortSignal): Promise<WriteResult> {
    return this.call('execute', request, signal) as Promise<WriteResult>;
  }
  reconcile(request: WriteRequest, signal: AbortSignal): Promise<WriteResult | null> {
    return this.call('reconcile', request, signal);
  }
}
