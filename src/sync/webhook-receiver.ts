import { createHmac, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { normalizeId, NOTION_ID_PATTERN } from '../domain/types.js';
import type { JobInput, SyncJobs } from '../storage/sync-jobs.js';

const maxBodyBytes = 1024 * 1024;
const rejectDrainMs = 1_000;
const events = new Set([
  'page.created',
  'page.content_updated',
  'page.properties_updated',
  'page.deleted',
  'page.undeleted',
  'page.moved',
  'page.permissions_updated',
]);

interface WebhookOptions {
  jobs: Pick<SyncJobs, 'enqueueEvent'>;
  dataSourceIds: readonly string[];
  sourceForPage?: (pageId: string) => string | null;
  secret?: string;
  onVerificationToken?: (token: string) => void | Promise<void>;
  onJobsQueued?: () => void;
}

/** Capture a single setup token in an operator-owned directory (Windows inherits its ACL). */
export function verificationTokenFile(path: string) {
  return (token: string): Promise<void> =>
    writeFile(path, token, { flag: 'wx', mode: 0o600, encoding: 'utf8', flush: true });
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function uuid(value: unknown): string | null {
  return typeof value === 'string' && NOTION_ID_PATTERN.test(value) ? normalizeId(value) : null;
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super();
  }
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  if (Number(request.headers['content-length']) > maxBodyBytes) throw new HttpError(413);
  const chunks: Buffer[] = [];
  let size = 0;
  // The error response owns the remaining input when a streaming upload crosses the limit.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = chunk;
    size += buffer.length;
    if (size > maxBodyBytes) throw new HttpError(413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

function rejectRequest(request: IncomingMessage, response: ServerResponse, status: number) {
  response.writeHead(status, { Connection: 'close', 'Content-Length': 0 });
  if (request.complete || request.destroyed) {
    response.end();
    return;
  }
  // Closing a socket with unread upload bytes can reset TCP before the client sees
  // the response. Send the complete HTTP response headers now, discard incoming
  // bytes without buffering, and allow only a short grace period before closing.
  response.flushHeaders();
  const timer = setTimeout(finish, rejectDrainMs).unref();
  function finish() {
    clearTimeout(timer);
    request.off('end', finish);
    request.off('close', finish);
    response.off('close', finish);
    response.end();
  }
  request.once('end', finish);
  request.once('close', finish);
  response.once('close', finish);
  request.resume();
}

function validSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header || !/^sha256=[a-fA-F0-9]{64}$/.test(header)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'));
}

export function createWebhookHandler(options: WebhookOptions): RequestListener {
  const registered = new Set(options.dataSourceIds.map(normalizeId));
  // Serialize simultaneous handshake deliveries. The token never becomes an authentication key
  // here: an operator must first match it in Notion and configure the secret independently.
  let captured: { token: string; saved: Promise<void> } | undefined;

  async function receive(request: IncomingMessage): Promise<number> {
    const header = request.headers['x-notion-signature'];
    if (options.secret && typeof header !== 'string') throw new HttpError(401);
    const raw = await readBody(request);
    if (
      options.secret &&
      !validSignature(options.secret, raw, typeof header === 'string' ? header : undefined)
    ) {
      throw new HttpError(401);
    }

    let event: Record<string, unknown>;
    try {
      event = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
    } catch {
      throw new HttpError(400);
    }

    if (!options.secret) {
      const token = event.verification_token;
      if (
        header !== undefined ||
        Object.keys(event).length !== 1 ||
        typeof token !== 'string' ||
        !/^[!-~]{1,512}$/.test(token)
      ) {
        throw new HttpError(401);
      }
      if (!options.onVerificationToken) throw new HttpError(503);
      if (captured && captured.token !== token) throw new HttpError(409);
      if (!captured) {
        const save = options.onVerificationToken;
        captured = { token, saved: Promise.resolve().then(() => save(token)) };
      }
      const delivery = captured;
      try {
        await delivery.saved;
      } catch (error) {
        if (captured === delivery) captured = undefined;
        throw error;
      }
      return 200;
    }

    const eventId = uuid(event.id);
    if (!eventId || typeof event.type !== 'string') throw new HttpError(400);
    if (!events.has(event.type)) return 204;
    const entity = object(event.entity);
    const pageId = uuid(entity.id);
    if (entity.type !== 'page' || !pageId) throw new HttpError(400);

    const parent = object(object(event.data).parent);
    const parentSource = parent.type === 'data_source' ? uuid(parent.id) : null;
    const localOwner = options.sourceForPage?.(pageId) ?? null;
    if (parentSource && !registered.has(parentSource) && !localOwner) return 204;

    const jobs: JobInput[] = [{ job_type: 'sync_page', target_id: pageId, priority: 100 }];
    if (event.type === 'page.deleted' || event.type === 'page.moved') {
      const affected = [...new Set([localOwner, parentSource])].filter(
        (s): s is string => s !== null && registered.has(s),
      );
      for (const source of affected.length ? affected : registered) {
        jobs.push({ job_type: 'tombstone_reconcile', target_id: source, priority: 50 });
      }
    }
    if (options.jobs.enqueueEvent(eventId, jobs)) options.onJobsQueued?.();
    return 200;
  }

  return async (request, response) => {
    if (request.url?.split('?', 1)[0] !== '/webhooks/notion') {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    try {
      response.writeHead(await receive(request)).end();
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 503;
      rejectRequest(request, response, status);
    }
  };
}
