import { isIP } from 'node:net';

export interface HttpDaemonConfig {
  transport: 'http';
  httpHost: string;
  httpPort: number;
  httpAuthToken: string;
  httpPublicOrigin?: string;
}

export function loadHttpConfig(env: NodeJS.ProcessEnv): HttpDaemonConfig | { transport: 'stdio' } {
  const mode = env.KB_TRANSPORT?.trim() || 'stdio';
  if (mode === 'stdio') return { transport: mode };
  if (mode !== 'http') throw new Error('KB_TRANSPORT must be stdio or http');
  const token = env.KB_HTTP_AUTH_TOKEN?.trim();
  if (!token || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token))
    throw new Error('HTTP transport requires a valid KB_HTTP_AUTH_TOKEN');
  if ([env.NOTION_TOKEN, env.NOTION_WEBHOOK_SECRET].some((s) => s?.trim() === token))
    throw new Error('Use a separate credential for KB_HTTP_AUTH_TOKEN');

  const host = (env.KB_HTTP_HOST?.trim() || '127.0.0.1').replace(/^\[([^\]]+)\]$/, '$1');
  if (!isIP(host) && !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host))
    throw new Error('KB_HTTP_HOST must be a bind address or hostname');
  const rawPort = env.KB_HTTP_PORT?.trim() || '8787';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535)
    throw new Error('KB_HTTP_PORT must be an integer from 1 to 65535');
  const config: HttpDaemonConfig = {
    transport: 'http',
    httpHost: host,
    httpPort: port,
    httpAuthToken: token,
  };
  if (env.KB_HTTP_PUBLIC_ORIGIN?.trim()) {
    try {
      const u = new URL(env.KB_HTTP_PUBLIC_ORIGIN.trim());
      if (
        u.protocol !== 'https:' ||
        u.username ||
        u.password ||
        u.pathname !== '/' ||
        u.search ||
        u.hash
      )
        throw new Error();
      config.httpPublicOrigin = u.origin;
    } catch {
      throw new Error('KB_HTTP_PUBLIC_ORIGIN must be an HTTPS origin');
    }
  }
  return config;
}
