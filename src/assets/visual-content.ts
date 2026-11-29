import { readFile, stat } from 'node:fs/promises';
import { withPreparedVideo, type MediaToolOptions } from '../ai/media-tools.js';
import type { AssetStore } from '../storage/asset-store.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import { rasterPreview } from './raster-preview.js';
import type { AssetVault } from './vault.js';
import { withVerifiedFile } from './verified-file.js';

const outputBytes = 1024 * 1024;
const maxVideoBytes = 128 * 1024 * 1024;
type Image = { type: 'image'; data: string; mimeType: string };
type Status =
  | 'included'
  | 'not_mirrored'
  | 'too_large'
  | 'frame_unavailable'
  | 'unsupported_format'
  | 'output_limit';
export interface VisualLocation {
  chunk_id: string;
  asset_id: string;
  status: Status;
  content_index?: number;
  at_ms?: number;
  reason?: 'ffmpeg_unavailable' | 'no_sample_in_interval';
}

/** Only verified vault objects enter this path. Each output image points back to its chunk and sampled PTS. */
export async function visualContent(
  rows: ExpansionRow[],
  assets: AssetStore,
  vault: AssetVault,
  maxBytes: number,
  options: MediaToolOptions = {},
) {
  const images: Image[] = [],
    visuals: VisualLocation[] = [];
  const groups = new Map<string, ExpansionRow[]>();
  for (const row of rows) {
    if (
      row.asset_id &&
      (row.modality === 'image' || (row.modality === 'video' && row.kind === 'video_segment'))
    ) {
      const group = groups.get(row.asset_id);
      if (group) group.push(row);
      else groups.set(row.asset_id, [row]);
    }
  }
  let remaining = outputBytes,
    videoBytes = maxVideoBytes;
  const signal = options.signal
    ? AbortSignal.any([AbortSignal.timeout(60_000), options.signal])
    : AbortSignal.timeout(60_000);
  for (const [assetId, group] of groups) {
    const row = group[0]!;
    const skip = (status: Status, subset = group) => {
      for (const chunk of subset)
        visuals.push({ chunk_id: chunk.chunk_id, asset_id: assetId, status });
    };
    if (!remaining || images.length >= 8) {
      skip('output_limit');
      continue;
    }
    const blob = row.blob_sha256 && assets.getBlob(row.blob_sha256);
    if (!blob) {
      skip('not_mirrored');
      continue;
    }
    const video = row.modality === 'video';
    if (blob.byte_size > Math.min(maxBytes, video ? maxVideoBytes : outputBytes)) {
      skip('too_large');
      continue;
    }
    if (blob.byte_size > (video ? videoBytes : remaining)) {
      skip('output_limit');
      continue;
    }
    async function append(path: string, expected: string, subset: ExpansionRow[], at_ms?: number) {
      const n = (await stat(path)).size;
      if (n > outputBytes) {
        skip('too_large', subset);
        return;
      }
      if (n > remaining || images.length >= 8) {
        skip('output_limit', subset);
        return;
      }
      const bytes = await readFile(path);
      const preview = rasterPreview(bytes, expected);
      if (preview.status !== 'included') {
        skip(preview.status, subset);
        return;
      }
      remaining -= bytes.length;
      const content_index = images.push({
        type: 'image',
        mimeType: preview.mimeType,
        data: bytes.toString('base64'),
      });
      for (const item of subset)
        visuals.push({
          chunk_id: item.chunk_id,
          asset_id: assetId,
          status: 'included',
          content_index,
          ...(at_ms === undefined ? {} : { at_ms }),
        });
    }
    if (video) videoBytes -= blob.byte_size;
    assets.bindVault(vault.identity);
    await withVerifiedFile(vault, blob, maxBytes, signal, async (path) => {
      if (!video) return append(path, blob.mime_type, group);
      await withPreparedVideo(
        path,
        async ({ frames, usedFfmpeg }) => {
          const selected = new Map<number, ExpansionRow[]>();
          for (const hit of group) {
            const f = frames.find(
              (frame) =>
                frame.start_ms >= hit.start_ms! &&
                (frame.start_ms < hit.end_ms! ||
                  (hit.start_ms === hit.end_ms && frame.start_ms === hit.end_ms)),
            );
            if (!f) {
              visuals.push({
                chunk_id: hit.chunk_id,
                asset_id: assetId,
                status: 'frame_unavailable',
                reason: usedFfmpeg ? 'no_sample_in_interval' : 'ffmpeg_unavailable',
              });
              continue;
            }
            const hits = selected.get(f.start_ms);
            if (hits) hits.push(hit);
            else selected.set(f.start_ms, [hit]);
          }
          for (const frame of frames) {
            const hits = selected.get(frame.start_ms);
            if (hits) {
              await append(frame.path, 'image/jpeg', hits, frame.start_ms);
              selected.delete(frame.start_ms);
            }
          }
        },
        { ...options, signal, includeFrames: true, includeAudio: false },
      );
    });
  }
  return { images, visuals };
}
