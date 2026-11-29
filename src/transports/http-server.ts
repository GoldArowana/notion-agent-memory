import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import { isIPv6 } from 'node:net';
import { Writable } from 'node:stream';
import {
  createMcpHandler,
  type McpServer,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import type { ZodType } from 'zod';
import { DefinitiveWriteError, OperationConflictError, type CreateInput } from '../domain/types.js';
import {
  bootstrapInput,
  recallInput,
  rememberInput,
  type MemoryTools,
} from '../mcp/memory-tools.js';
import { capturePageInput, CaptureInputError } from '../service/quick-capture.js';
import { MemoryReviewRequiredError } from '../service/memory-lifecycle.js';
import { BodyLimitError, readBody, rejectRequest } from './http-body.js';
import type { HttpDaemonConfig } from './http-config.js';

interface DaemonRoutes {
  mcpFactory: () => McpServer;
  capture?: (input: CreateInput) => Promise<unknown>;
  memory?: MemoryTools;
  enableMemoryWrites?: boolean;
  webhook?: RequestListener;
}

const digest = (s: string) => createHash('sha256').update(s).digest();
const maxMcpBytes = 4 * 1024 * 1024;

class MemoryBodyError extends Error {}

function memoryBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new MemoryBodyError(
    issue?.code === 'custom'
      ? issue.message
      : 'Invalid memory request field: ' + String(issue?.path[0] ?? 'request'),
  );
}

function trustedRequestOrigin(req: IncomingMessage, config: HttpDaemonConfig): string | undefined {
  const port = req.socket.localPort!;
  const local = req.socket.localAddress?.replace(/^::ffff:(?=\d+\.)/, '');
  const direct = [config.httpHost, local].filter((host): host is string =>
    Boolean(host && host !== '0.0.0.0' && host !== '::'),
  );
  if (local === '::1' || local?.startsWith('127.') || config.httpHost === 'localhost') {
    direct.push('localhost', '127.0.0.1', '::1');
  }
  const origins = direct.map(
    (host) => new URL('http://' + (isIPv6(host) ? '[' + host + ']' : host) + ':' + port),
  );
  if (config.httpPublicOrigin) origins.push(new URL(config.httpPublicOrigin));
  const origin = req.headers.origin;
  const host = req.headers.host?.toLowerCase();
  if (origin !== undefined && !origins.some((u) => u.origin === origin)) return undefined;
  return origins.find(
    (u) =>
      u.host === host ||
      u.hostname + ':' + (u.port || (u.protocol === 'https:' ? '443' : '80')) === host,
  )?.origin;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res
    .writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    .end(JSON.stringify(value));
}

/** Bridge node:http to the SDK's fetch handler. Keep the body and response stream per request. */
async function mcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handler: McpHttpHandler,
  origin: string,
) {
  const body = req.method === 'POST' ? await readBody(req, maxMcpBytes) : undefined;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || ['authorization', 'cookie', 'proxy-authorization'].includes(key))
      continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  const abort = new AbortController();
  const disconnected = () => abort.abort();
  res.once('close', disconnected);
  try {
    if (res.destroyed) return;
    const request = new Request(origin + req.url, {
      method: req.method!,
      headers,
      signal: abort.signal,
      ...(body === undefined ? {} : { body: new Uint8Array(body) }),
    });
    const result = await handler.fetch(request);
    result.headers.forEach((value, key) => res.setHeader(key, value));
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(result.status);
    if (result.body) {
      res.flushHeaders();
      await result.body.pipeTo(Writable.toWeb(res), { signal: abort.signal });
    } else res.end();
  } finally {
    res.off('close', disconnected);
  }
}

export async function startHttpDaemon(config: HttpDaemonConfig, routes: DaemonRoutes) {
  if (!config.httpAuthToken) throw new Error('HTTP transport requires KB_HTTP_AUTH_TOKEN');
  const tokenHash = digest(config.httpAuthToken);
  const handler = createMcpHandler(routes.mcpFactory, { maxRequestBodySize: maxMcpBytes });
  const post = new Map<string, ((body: unknown) => unknown) | undefined>();
  const { capture, memory } = routes;
  post.set('/api/v1/capture', capture && ((body) => capture(capturePageInput(body))));
  if (memory) {
    post.set('/api/v1/memory/bootstrap', (body) =>
      memory.bootstrap(memoryBody(bootstrapInput, body)),
    );
    post.set('/api/v1/memory/recall', (body) => memory.recall(memoryBody(recallInput, body)));
    post.set(
      '/api/v1/memory/remember',
      routes.enableMemoryWrites
        ? (body) => memory.remember(memoryBody(rememberInput, body))
        : undefined,
    );
  }
  let closing: Promise<void> | undefined;
  async function route(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split('?', 1)[0];
    if (
      path === '/mcp' ||
      path?.startsWith('/mcp/') ||
      path === '/api' ||
      path?.startsWith('/api/')
    ) {
      const headers = req.headersDistinct.authorization;
      const bearer = headers?.length === 1 && /^Bearer +([a-z\d._~+/-]+=*)$/i.exec(headers[0]!);
      if (!bearer || !timingSafeEqual(tokenHash, digest(bearer[1]!))) {
        rejectRequest(req, res, 401, {
          'WWW-Authenticate': 'Bearer realm="notion-knowledge-base"',
        });
        return;
      }
    }
    const origin = trustedRequestOrigin(req, config);
    if (!origin) return rejectRequest(req, res, 403);
    if (closing) return rejectRequest(req, res, 503);
    if (path === '/healthz') {
      if (req.method !== 'GET') return rejectRequest(req, res, 405, { Allow: 'GET' });
      return json(res, 200, { status: 'ok' });
    }
    if (path === '/mcp') {
      if (!['GET', 'POST', 'DELETE'].includes(req.method!))
        return rejectRequest(req, res, 405, { Allow: 'GET, POST, DELETE' });
      return mcpRequest(req, res, handler, origin);
    }
    if (path === '/webhooks/notion' && routes.webhook) return routes.webhook(req, res);
    if (!path || !post.has(path)) return rejectRequest(req, res, 404);
    if (req.method !== 'POST') return rejectRequest(req, res, 405, { Allow: 'POST' });
    const handle = post.get(path);
    if (!handle) return rejectRequest(req, res, 403);
    if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      return rejectRequest(req, res, 415);
    const bytes = await readBody(req, 1024 * 1024);
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      return json(res, 400, { error: 'Expected a UTF-8 JSON request body.' });
    }
    const result = await handle(payload);
    json(res, 200, result);
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof BodyLimitError) rejectRequest(req, res, 413);
      else if (error instanceof CaptureInputError || error instanceof MemoryBodyError)
        json(res, 400, { error: error.message });
      else if (error instanceof MemoryReviewRequiredError)
        json(res, 409, {
          code: 'memory_review_required',
          error:
            'Review the replacement draft and predecessor in Notion before another supersession.',
          predecessor_page_id: error.predecessor_page_id,
          replacement_page_id: error.replacement_page_id,
        });
      else if (error instanceof OperationConflictError)
        json(res, 409, { error: 'Reuse an operation_id only with its original request.' });
      else if (req.url?.startsWith('/api/v1/memory/') && error instanceof DefinitiveWriteError)
        json(res, 422, {
          error: 'Memory write rejected. Check the target, scope and write preconditions.',
        });
      else
        json(res, 502, {
          error: 'Request failed. For a write, verify its receipt using the same operation_id.',
        });
    });
  });
  try {
    server.listen(config.httpPort, config.httpHost);
    await once(server, 'listening');
  } catch (error) {
    await handler.close();
    throw error;
  }
  return {
    server,
    close: () =>
      (closing ??= (async () => {
        const stopped = new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        // End SSE subscriptions immediately and bound the lifetime of disconnected uploads.
        const timer = setTimeout(() => server.closeAllConnections(), 5000).unref();
        const settled = await Promise.allSettled([stopped, handler.close()]);
        clearTimeout(timer);
        for (const result of settled) if (result.status === 'rejected') throw result.reason;
      })()),
  };
}
