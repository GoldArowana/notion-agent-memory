import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

function storageUrl(value: string, name: string, allowLocalHttp = false): string {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      (url.protocol !== 'https:' && !(allowLocalHttp && local && url.protocol === 'http:')) ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    return url.href.replace(/\/$/, '');
  } catch {
    throw new Error(
      name + ' must be an HTTPS endpoint without credentials, a query, or a fragment',
    );
  }
}

function s3Config(env: NodeJS.ProcessEnv) {
  const endpoint = env.KB_S3_ENDPOINT?.trim();
  const bucket = env.KB_S3_BUCKET?.trim();
  const accessKeyId = env.KB_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.KB_S3_SECRET_ACCESS_KEY?.trim();
  const publicUrl = env.KB_S3_PUBLIC_BASE_URL?.trim();
  const region = env.KB_S3_REGION?.trim();
  if (![endpoint, bucket, accessKeyId, secretAccessKey, publicUrl, region].some(Boolean))
    return undefined;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey)
    throw new Error(
      'S3 storage requires KB_S3_ENDPOINT, KB_S3_BUCKET, KB_S3_ACCESS_KEY_ID and KB_S3_SECRET_ACCESS_KEY',
    );
  return {
    endpoint: storageUrl(endpoint, 'KB_S3_ENDPOINT', true),
    region: region || 'auto',
    bucket,
    accessKeyId,
    secretAccessKey,
    ...(publicUrl ? { publicBaseUrl: storageUrl(publicUrl, 'KB_S3_PUBLIC_BASE_URL') } : {}),
  };
}

export function loadAssetConfig(env: NodeJS.ProcessEnv, cachePath: string) {
  const configuredSize = env.KB_MAX_ASSET_BYTES?.trim() || String(500 * 1024 * 1024);
  const maxBytes = Number(configuredSize);
  if (!/^\d+$/.test(configuredSize) || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error('KB_MAX_ASSET_BYTES must be a positive safe integer');
  const mirror = env.KB_MIRROR_EXTERNAL_MEDIA?.trim() || 'true';
  if (mirror !== 'true' && mirror !== 'false')
    throw new Error('KB_MIRROR_EXTERNAL_MEDIA must be true or false');
  const roots = env.KB_INGEST_ROOTS?.trim();
  const ingestRoots = roots ? roots.split(delimiter).map((entry) => entry.trim()) : [];
  if (ingestRoots.some((entry) => !entry || !isAbsolute(entry)))
    throw new Error(
      'KB_INGEST_ROOTS requires absolute directories separated by the platform path delimiter',
    );
  return {
    assetDir: env.KB_ASSET_DIR?.trim()
      ? resolve(env.KB_ASSET_DIR.trim())
      : join(dirname(cachePath), 'assets'),
    maxBytes,
    mirrorExternalMedia: mirror === 'true',
    ingestRoots: [...new Set(ingestRoots.map((entry) => resolve(entry)))],
    s3: s3Config(env),
  };
}
