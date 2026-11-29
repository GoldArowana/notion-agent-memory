import { createHash, createHmac } from 'node:crypto';

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

const algorithm = 'AWS4-HMAC-SHA256';
export const emptyPayloadHash = createHash('sha256').update('').digest('hex');

// S3 signs the encoded UTF-8 bytes. encodeURIComponent leaves five reserved characters unescaped.
function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function queryPairs(url: URL): string[][] {
  if (!url.search) return [];
  return url.search
    .slice(1)
    .split('&')
    .map((entry) => {
      const eq = entry.indexOf('=');
      const key = eq < 0 ? entry : entry.slice(0, eq);
      const value = eq < 0 ? '' : entry.slice(eq + 1);
      return [decodeURIComponent(key), decodeURIComponent(value)];
    });
}

function canonicalQuery(pairs: string[][]): string {
  return pairs
    .map(([name, value]) => [encode(name!), encode(value!)])
    .sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : x! > y! ? 1 : 0))
    .map(([key, value]) => key + '=' + value)
    .join('&');
}

function timestamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

function signature(
  creds: S3Credentials,
  date: string,
  method: string,
  url: URL,
  query: string,
  headers: Headers,
  payloadHash: string,
) {
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(';');
  const canonicalHeaders = names
    .map(
      (key) =>
        key +
        ':' +
        headers
          .get(key)!
          .trim()
          .replace(/[ \t]+/g, ' ') +
        '\n',
    )
    .join('');
  const path = url.pathname
    .split('/')
    .map((s) => encode(decodeURIComponent(s)))
    .join('/');
  const canonical = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const hash = createHash('sha256').update(canonical).digest('hex');
  const day = date.slice(0, 8);
  const scope = day + '/' + creds.region + '/s3/aws4_request';
  const stringToSign = [algorithm, date, scope, hash].join('\n');
  let key: Buffer = Buffer.from('AWS4' + creds.secretAccessKey);
  for (const term of [day, creds.region, 's3', 'aws4_request']) {
    key = createHmac('sha256', key).update(term).digest();
  }
  const digest = createHmac('sha256', key).update(stringToSign).digest('hex');
  return { digest, scope, signedHeaders };
}

export function signS3Request(
  creds: S3Credentials,
  method: string,
  url: URL,
  headers: HeadersInit = {},
  payloadHash = emptyPayloadHash,
  now = new Date(),
): Headers {
  if (!/^[0-9a-f]{64}$/.test(payloadHash)) throw new Error('Invalid S3 payload hash');
  const signed = new Headers(headers);
  signed.delete('authorization');
  signed.set('host', url.host);
  const date = timestamp(now);
  signed.set('x-amz-date', date);
  signed.set('x-amz-content-sha256', payloadHash);
  const { digest, scope, signedHeaders } = signature(
    creds,
    date,
    method,
    url,
    canonicalQuery(queryPairs(url)),
    signed,
    payloadHash,
  );
  signed.set(
    'authorization',
    algorithm +
      ' Credential=' +
      creds.accessKeyId +
      '/' +
      scope +
      ',SignedHeaders=' +
      signedHeaders +
      ',Signature=' +
      digest,
  );
  return signed;
}

export function presignS3Get(
  creds: S3Credentials,
  input: URL,
  expiresInSeconds: number,
  now = new Date(),
): string {
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 604800)
    throw new Error('S3 presign lifetime must be 1 through 604800 seconds');
  const url = new URL(input);
  const pairs = queryPairs(url);
  if (pairs.some(([name]) => name!.toLowerCase().startsWith('x-amz-')))
    throw new Error('Unexpected S3 signing parameter');
  const date = timestamp(now);
  const scope = date.slice(0, 8) + '/' + creds.region + '/s3/aws4_request';
  pairs.push(
    ['X-Amz-Algorithm', algorithm],
    ['X-Amz-Credential', creds.accessKeyId + '/' + scope],
    ['X-Amz-Date', date],
    ['X-Amz-Expires', String(expiresInSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
  );
  const query = canonicalQuery(pairs);
  const { digest } = signature(
    creds,
    date,
    'GET',
    url,
    query,
    new Headers({ host: url.host }),
    'UNSIGNED-PAYLOAD',
  );
  url.search = query + '&X-Amz-Signature=' + digest;
  return url.href;
}
