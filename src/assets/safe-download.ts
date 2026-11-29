import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';

/** Messages are safe for local job receipts. Never include signed URLs or filesystem paths. */
export class AssetInputError extends Error {}
export class DownloadHttpError extends AssetInputError {
  constructor(readonly status: number) {
    super('Media origin returned HTTP ' + status);
  }
}

const reserved = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  reserved.addSubnet(ip, bits, 'ipv4');
// Azure's fabric virtual IP is link-local to a VM despite its public-looking number.
reserved.addAddress('168.63.129.16', 'ipv4');
for (const [ip, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  reserved.addSubnet(ip, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publiclyRoutable(address: LookupAddress): boolean {
  if (isIP(address.address) !== address.family) return false;
  if (address.family === 4) return !reserved.check(address.address, 'ipv4');
  return globalV6.check(address.address, 'ipv6') && !reserved.check(address.address, 'ipv6');
}

function parseUrl(input: string, base?: URL) {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new AssetInputError('Invalid media URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new AssetInputError('Media URL must use HTTPS without embedded credentials');
  return url;
}

async function pinnedAddresses(url: URL, resolve: Resolve): Promise<LookupAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(hostname);
  if (
    !family &&
    (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/i.test(hostname))
  )
    throw new AssetInputError('Media URL must resolve to a public address');
  const addresses = family ? [{ address: hostname, family }] : await resolve(hostname);
  if (!addresses.length || !addresses.every(publiclyRoutable))
    throw new AssetInputError('Media URL must resolve to a public address');
  return addresses;
}

type Resolve = (name: string) => Promise<LookupAddress[]>;
type Send = (url: URL, addresses: LookupAddress[], signal: AbortSignal) => Promise<IncomingMessage>;

const requestPinned: Send = (url, addresses, signal) =>
  new Promise((resolve, reject) => {
    // Keep the original authority for TLS and Host. DNS is never consulted again
    // by this request, and sockets cannot be reused across validation decisions.
    const request = get(
      url,
      {
        agent: false,
        signal,
        headers: { 'accept-encoding': 'identity' },
        lookup: (_host, options, callback) =>
          options.all
            ? callback(null, addresses)
            : callback(null, addresses[0]!.address, addresses[0]!.family),
      },
      resolve,
    );
    request.setTimeout(30_000, () =>
      request.destroy(new AssetInputError('Media origin timed out')),
    );
    request.on('error', reject);
  });

export interface DownloadedAsset {
  body: Readable;
  contentLength?: number;
  contentType?: string;
  url: string;
}

export function createDownloader(
  resolve: Resolve = (name) => lookup(name, { all: true, verbatim: true }),
  send: Send = requestPinned,
) {
  return async (input: string, signal?: AbortSignal): Promise<DownloadedAsset> => {
    const timeout = AbortSignal.timeout(10 * 60_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      let url = parseUrl(input);
      for (let redirects = 0; ; redirects++) {
        deadline.throwIfAborted();
        const addresses = await pinnedAddresses(url, resolve);
        deadline.throwIfAborted();
        const response = await send(url, addresses, deadline);
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.destroy();
          if (!response.headers.location || redirects >= 5)
            throw new AssetInputError(
              'Media origin exceeded the redirect limit or omitted a redirect location',
            );
          url = parseUrl(response.headers.location, url);
          continue;
        }
        if (status !== 200) {
          response.destroy();
          throw new DownloadHttpError(status);
        }
        const encoding = response.headers['content-encoding'];
        if (encoding && encoding.toLowerCase() !== 'identity') {
          response.destroy();
          throw new AssetInputError('Encoded media responses are unsupported');
        }
        const rawLength = response.headers['content-length'];
        if (
          rawLength !== undefined &&
          (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(Number(rawLength)))
        ) {
          response.destroy();
          throw new AssetInputError('Invalid media content length');
        }
        const contentType = response.headers['content-type'];
        return {
          body: response,
          url: url.href,
          ...(rawLength !== undefined ? { contentLength: Number(rawLength) } : {}),
          ...(contentType ? { contentType } : {}),
        };
      }
    } catch (error) {
      if (error instanceof AssetInputError) throw error;
      if (signal?.aborted) throw new AssetInputError('Media download was cancelled');
      throw new AssetInputError('Media origin connection failed');
    }
  };
}
export const downloadAsset = createDownloader();
