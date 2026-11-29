import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

export class BodyLimitError extends Error {}

/** Keep the request readable for a bounded drain if a streaming upload crosses the limit. */
export async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(request.headers['content-length']) > limit) throw new BodyLimitError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = chunk;
    size += buffer.length;
    if (size > limit) throw new BodyLimitError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

export function rejectRequest(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders = {},
) {
  response.writeHead(status, { ...headers, Connection: 'close', 'Content-Length': 0 });
  if (request.complete || request.destroyed) {
    response.end();
    return;
  }
  // Closing a socket with unread upload bytes can reset TCP before the client sees
  // the response. Send the headers now and discard input for at most one second.
  response.flushHeaders();
  const timer = setTimeout(finish, 1_000).unref();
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
