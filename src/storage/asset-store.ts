import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { NOTION_ID_PATTERN, normalizeId, type MediaAsset, type Modality } from '../domain/types.js';
import { assetLocationIdentity } from '../notion/block-mapper.js';
import { transaction } from './transaction.js';
import type { PerceptionStore } from './perception-store.js';
import type { SyncJobs } from './sync-jobs.js';

export interface NewBlob {
  sha256: string;
  byte_size: number;
  mime_type: string;
  storage_backend: 'local_fs' | 's3_r2';
  storage_key: string;
  public_or_cdn_url: string | null;
}
export interface AssetBlob extends NewBlob {
  created_at: string;
  verified_at: string;
}
export interface StoredAsset extends MediaAsset {
  filename: string | null;
  blob_sha256: string | null;
  mime_type: string | null;
  byte_size: number | null;
  mirror_attempts: number;
  last_error: string | null;
  ai_metadata_json: string;
  updated_at: string;
  binding_version: string;
  mirror_eligible: number;
  ai_revision: number | null;
}
export interface AssetAttachment {
  block_id: string;
  blob: AssetBlob;
  persistent_uri: string;
  filename?: string | null;
  original_url?: string;
  modality?: Modality;
}
interface LocalInput {
  asset_id: string;
  page_id: string;
  modality: Modality;
  filename: string | null;
  caption: string;
  blob: AssetBlob;
  persistent_uri: string;
}
export interface LocalAsset extends Omit<LocalInput, 'blob'> {
  block_id: null;
  blob_sha256: string;
  mime_type: string;
  byte_size: number;
  created_at: string;
}

const visiblePage = `SELECT page_id FROM sources JOIN active_data_sources USING(data_source_id) WHERE status='active'`;
const visibleMedia = `FROM media_assets m JOIN sources s USING(page_id) JOIN active_data_sources d USING(data_source_id) WHERE s.status='active'`;
const current = `asset_id=? AND binding_version=? AND page_id IN (${visiblePage}) AND blob_sha256 IS NULL AND mirror_eligible=1`;

function sameContent(asset: MediaAsset, old: StoredAsset): boolean {
  return (
    old.modality === asset.modality &&
    old.block_id === asset.block_id &&
    (old.sha256 && asset.sha256
      ? old.sha256 === asset.sha256
      : old.hosting_type === asset.hosting_type &&
        assetLocationIdentity(old.hosting_type, old.original_url) ===
          assetLocationIdentity(asset.hosting_type, asset.original_url))
  );
}

/** SQL writes used by asynchronous workers verify the active page and the exact file generation. */
export class AssetStore {
  private readonly statements = new Map<string, StatementSync>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly jobs: SyncJobs,
    private readonly mirrorExternalMedia: boolean,
    private readonly perception: PerceptionStore,
  ) {}
  private stmt(sql: string) {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  private scoped(asset: StoredAsset | undefined): StoredAsset | null {
    if (!asset) return null;
    if (!this.mirrorExternalMedia && asset.hosting_type === 'external') asset.mirror_eligible = 0;
    return asset;
  }
  get(assetOrBlockId: string): StoredAsset | null {
    return (
      this.getById(assetOrBlockId) ??
      (NOTION_ID_PATTERN.test(assetOrBlockId) ? this.getByBlock(assetOrBlockId) : null)
    );
  }
  getById(assetId: string): StoredAsset | null {
    const normal = NOTION_ID_PATTERN.test(assetId) ? normalizeId(assetId) : assetId;
    return this.scoped(
      this.stmt(
        `SELECT m.* ${visibleMedia} AND m.asset_id IN (?,?) ORDER BY m.asset_id=? DESC LIMIT 1`,
      ).get(assetId, normal, assetId) as unknown as StoredAsset | undefined,
    );
  }
  getByBlock(blockId: string): StoredAsset | null {
    return this.scoped(
      this.stmt(`SELECT m.* ${visibleMedia} AND m.block_id=?`).get(
        normalizeId(blockId),
      ) as unknown as StoredAsset | undefined,
    );
  }
  list(pageId?: string): StoredAsset[] {
    const rows = (pageId
      ? this.stmt(`SELECT m.* ${visibleMedia} AND m.page_id=? ORDER BY m.asset_id`).all(
          normalizeId(pageId),
        )
      : this.stmt(
          `SELECT m.* ${visibleMedia} ORDER BY m.asset_id`,
        ).all()) as unknown as StoredAsset[];
    return rows.map((row) => this.scoped(row)!);
  }
  metrics() {
    const r = this.stmt(
      `SELECT (SELECT count(*) FROM asset_blobs) AS totalBlobs,
      (SELECT coalesce(sum(byte_size),0) FROM asset_blobs) AS totalVaultBytes,
      (SELECT count(*) ${visibleMedia} AND mirror_eligible=1 AND (? OR hosting_type='notion_hosted') AND processing_status='pending_mirror') AS pendingMirrorCount`,
    ).get(Number(this.mirrorExternalMedia))!;
    return {
      totalBlobs: Number(r.totalBlobs),
      totalVaultBytes: Number(r.totalVaultBytes),
      pendingMirrorCount: Number(r.pendingMirrorCount),
    };
  }

  /** Local-only handles have a real source page and no Notion block. */
  getLocal(id: string): LocalAsset | null {
    if (!NOTION_ID_PATTERN.test(id)) return null;
    const row = this.stmt(
      `SELECT l.*,NULL AS block_id,b.mime_type,b.byte_size FROM local_asset_ingests l JOIN asset_blobs b ON b.sha256=l.blob_sha256
      WHERE l.asset_id=? AND l.page_id IN (${visiblePage})`,
    ).get(normalizeId(id));
    return (row as unknown as LocalAsset) ?? null;
  }
  listLocal(pageId: string): LocalAsset[] {
    return this.stmt(
      `SELECT l.*,NULL AS block_id,b.mime_type,b.byte_size FROM local_asset_ingests l JOIN asset_blobs b ON b.sha256=l.blob_sha256
      WHERE l.page_id=? AND l.page_id IN (${visiblePage}) ORDER BY l.asset_id`,
    ).all(normalizeId(pageId)) as unknown as LocalAsset[];
  }

  saveLocal(input: LocalInput, onSaved?: () => void): LocalAsset {
    const id = normalizeId(input.asset_id),
      pageId = normalizeId(input.page_id);
    const save = () => {
      if (!this.stmt(`SELECT 1 FROM (${visiblePage}) WHERE page_id=?`).get(pageId))
        throw new Error('Local asset page is not active');
      this.stmt(
        `INSERT INTO local_asset_ingests(asset_id,page_id,modality,blob_sha256,filename,caption,persistent_uri,created_at)
        VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        pageId,
        input.modality,
        input.blob.sha256,
        input.filename,
        input.caption,
        input.persistent_uri,
        new Date().toISOString(),
      );
      onSaved?.();
      return this.getLocal(id)!;
    };
    return this.db.isTransaction ? save() : transaction(this.db, save);
  }

  getBlob(sha: string): AssetBlob | null {
    return (
      (this.stmt('SELECT * FROM asset_blobs WHERE sha256=?').get(sha) as unknown as AssetBlob) ??
      null
    );
  }
  putBlob(blob: NewBlob): AssetBlob {
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO asset_blobs(sha256,byte_size,mime_type,storage_backend,storage_key,public_or_cdn_url,created_at,verified_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(sha256) DO UPDATE SET public_or_cdn_url=excluded.public_or_cdn_url
      WHERE asset_blobs.storage_backend=excluded.storage_backend AND asset_blobs.storage_key=excluded.storage_key
       AND asset_blobs.byte_size=excluded.byte_size AND asset_blobs.public_or_cdn_url IS NOT excluded.public_or_cdn_url`,
    ).run(
      blob.sha256,
      blob.byte_size,
      blob.mime_type,
      blob.storage_backend,
      blob.storage_key,
      blob.public_or_cdn_url,
      now,
      now,
    );
    const winner = this.getBlob(blob.sha256)!;
    if (winner.byte_size !== blob.byte_size)
      throw new Error('CAS byte count disagrees with registered digest');
    return winner;
  }
  bindVault(identity: string): void {
    if (!identity) throw new Error('Missing vault identity');
    this.stmt(
      "INSERT INTO sync_state(key,value) VALUES('asset_vault_identity',?) ON CONFLICT DO NOTHING",
    ).run(identity);
    if (
      this.stmt("SELECT value FROM sync_state WHERE key='asset_vault_identity'").get()!.value !==
      identity
    )
      throw new Error('Cache is bound to a different asset vault');
  }
  claimBlob(sha: string, token: string, nowMs: number): boolean {
    return (
      this.stmt(
        `INSERT INTO asset_publish_leases(sha256,token,expires_at) VALUES(?,?,?)
      ON CONFLICT(sha256) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at WHERE expires_at<=?`,
      ).run(sha, token, nowMs + 60_000, nowMs).changes === 1
    );
  }
  renewBlob(sha: string, token: string, nowMs: number): boolean {
    return (
      this.stmt(
        'UPDATE asset_publish_leases SET expires_at=? WHERE sha256=? AND token=? AND expires_at>?',
      ).run(nowMs + 60_000, sha, token, nowMs).changes === 1
    );
  }
  releaseBlob(sha: string, token: string): void {
    this.stmt('DELETE FROM asset_publish_leases WHERE sha256=? AND token=?').run(sha, token);
  }
  refreshUrl(asset: StoredAsset, url: string, expires: string | null): boolean {
    return (
      this.stmt(
        `UPDATE media_assets SET original_url=?,url_expires_at=?,updated_at=? WHERE ${current}`,
      ).run(url, expires, new Date().toISOString(), asset.asset_id, asset.binding_version)
        .changes === 1
    );
  }
  beginAttempt(asset: StoredAsset): boolean {
    return (
      this.stmt(
        `UPDATE media_assets SET mirror_attempts=mirror_attempts+1,updated_at=? WHERE ${current}`,
      ).run(new Date().toISOString(), asset.asset_id, asset.binding_version).changes === 1
    );
  }
  fail(asset: StoredAsset, reason: string): boolean {
    return (
      this.stmt(
        `UPDATE media_assets SET processing_status='failed',last_error=?,updated_at=? WHERE ${current}`,
      ).run(reason.slice(0, 512), new Date().toISOString(), asset.asset_id, asset.binding_version)
        .changes === 1
    );
  }
  bindBlob(asset: StoredAsset, blob: AssetBlob, uri: string): boolean {
    return transaction(this.db, () => {
      const analysis = asset.modality !== 'file';
      const changed =
        this.stmt(
          `UPDATE media_assets SET blob_sha256=?,sha256=?,persistent_uri=?,mime_type=?,byte_size=?,
          processing_status=?,ai_revision=NULL,last_error=NULL,updated_at=? WHERE ${current}`,
        ).run(
          blob.sha256,
          blob.sha256,
          uri,
          blob.mime_type,
          blob.byte_size,
          analysis ? 'pending_ai' : 'mirrored',
          new Date().toISOString(),
          asset.asset_id,
          asset.binding_version,
        ).changes === 1;
      if (changed && analysis) this.jobs.enqueueAnalysisInTransaction(asset.block_id, true);
      return changed;
    });
  }

  /** Called inside page indexing. Preserve enrichment only for the same media content. */
  saveBinding(
    item: MediaAsset,
    old: StoredAsset | undefined,
    active: boolean,
    attachment?: AssetAttachment,
    restored = false,
  ): StoredAsset {
    const same = old && sameContent(item, old) ? old : undefined;
    const status =
      item.processing_status === 'pending_mirror' ||
      (item.processing_status as string) === 'pending'
        ? (same?.processing_status ?? 'pending_mirror')
        : item.processing_status;
    const now = new Date().toISOString();
    const keepNewerUrl =
      same?.hosting_type === 'notion_hosted' &&
      same.url_expires_at &&
      Date.parse(same.url_expires_at) > Date.parse(item.url_expires_at ?? '');
    const binding: StoredAsset = {
      ...item,
      asset_id:
        old?.asset_id ??
        (NOTION_ID_PATTERN.test(item.asset_id) ? normalizeId(item.asset_id) : item.asset_id),
      block_id: normalizeId(item.block_id),
      page_id: normalizeId(item.page_id),
      original_url: keepNewerUrl ? same.original_url : item.original_url,
      url_expires_at: keepNewerUrl ? same.url_expires_at : item.url_expires_at,
      filename: item.filename ?? same?.filename ?? null,
      blob_sha256: same?.blob_sha256 ?? null,
      mime_type: same?.mime_type ?? null,
      byte_size: same?.byte_size ?? null,
      persistent_uri: same?.persistent_uri ?? item.persistent_uri,
      sha256: same?.sha256 ?? item.sha256,
      transcript_or_ocr: item.transcript_or_ocr ?? same?.transcript_or_ocr ?? null,
      processing_status: status,
      mirror_attempts: same?.mirror_attempts ?? 0,
      last_error: same?.last_error ?? null,
      ai_metadata_json: same?.ai_metadata_json ?? '{}',
      ai_revision: same?.ai_revision ?? null,
      updated_at: now,
      binding_version:
        (!restored && same?.page_id === item.page_id ? same.binding_version : undefined) ??
        randomUUID(),
      mirror_eligible: Number(item.hosting_type === 'notion_hosted' || this.mirrorExternalMedia),
    };
    if (attachment) {
      if (
        !active ||
        attachment.block_id !== binding.block_id ||
        (attachment.original_url !== undefined &&
          attachment.original_url !== binding.original_url) ||
        (attachment.modality !== undefined && attachment.modality !== binding.modality)
      )
        throw new Error('Attached media does not match the indexed Notion block');
      Object.assign(binding, {
        blob_sha256: attachment.blob.sha256,
        sha256: attachment.blob.sha256,
        mime_type: attachment.blob.mime_type,
        byte_size: attachment.blob.byte_size,
        persistent_uri: attachment.persistent_uri,
        filename: attachment.filename ?? binding.filename,
        processing_status:
          attachment.blob.sha256 === same?.blob_sha256
            ? same.processing_status
            : binding.modality === 'file'
              ? 'mirrored'
              : 'pending_ai',
        ai_revision: attachment.blob.sha256 === same?.blob_sha256 ? same.ai_revision : null,
        last_error: null,
      });
    }
    const columns = [
      'asset_id',
      'block_id',
      'page_id',
      'modality',
      'hosting_type',
      'filename',
      'original_url',
      'url_expires_at',
      'blob_sha256',
      'persistent_uri',
      'sha256',
      'transcript_or_ocr',
      'processing_status',
      'mime_type',
      'byte_size',
      'mirror_attempts',
      'last_error',
      'ai_metadata_json',
      'ai_revision',
      'updated_at',
      'binding_version',
      'mirror_eligible',
    ] as const;
    const fields = columns.filter((k) => k !== 'asset_id');
    this.stmt(
      `INSERT INTO media_assets(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})
      ON CONFLICT(asset_id) DO UPDATE SET ${fields.map((k) => k + '=excluded.' + k).join(',')}`,
    ).run(...columns.map((k) => binding[k]));
    if (
      active &&
      binding.mirror_eligible &&
      !binding.blob_sha256 &&
      binding.processing_status === 'pending_mirror' &&
      (restored || !same || same.page_id !== binding.page_id || !same.mirror_eligible)
    )
      this.jobs.enqueueMirrorInTransaction(binding.block_id, true);
    const changedBinding =
      restored || binding.blob_sha256 !== old?.blob_sha256 || old?.page_id !== binding.page_id;
    if (
      active &&
      binding.blob_sha256 &&
      binding.modality !== 'file' &&
      (changedBinding || (binding.ai_revision !== null && this.perception.isStale(binding)))
    ) {
      if (binding.ai_revision === null || !this.perception.restoreInTransaction(binding)) {
        this.stmt("UPDATE media_assets SET processing_status='pending_ai' WHERE asset_id=?").run(
          binding.asset_id,
        );
        this.jobs.enqueueAnalysisInTransaction(binding.block_id, true);
      }
    } else if (!active || !binding.blob_sha256 || binding.modality === 'file') {
      this.stmt(
        "UPDATE sync_jobs SET status='completed',updated_at=? WHERE job_type='analyze_asset' AND target_id=? AND status='queued'",
      ).run(now, binding.block_id);
    }
    if (binding.blob_sha256 || !binding.mirror_eligible || !active)
      this.retireBlock(binding.block_id);
    return binding;
  }

  /** Update the mirror policy only where it changed, including rows upgraded from v3. */
  configurePolicy(): void {
    const eligible = Number(this.mirrorExternalMedia);
    for (const row of this.stmt(
      `UPDATE media_assets SET mirror_eligible=?,binding_version=lower(hex(randomblob(16))) WHERE hosting_type='external' AND mirror_eligible<>? AND page_id IN (${visiblePage}) RETURNING block_id,processing_status`,
    ).all(eligible, eligible)) {
      if (eligible && row.processing_status === 'pending_mirror')
        this.jobs.enqueueMirrorInTransaction(String(row.block_id), true);
    }
    this.retireUnneeded();
    this.perception.restoreStaleInTransaction();
  }

  retireBlock(blockId: string): void {
    this.stmt(
      "UPDATE sync_jobs SET status='completed',updated_at=? WHERE job_type='mirror_asset' AND target_id=? AND status='queued'",
    ).run(new Date().toISOString(), blockId);
  }
  archivePage(pageId: string): void {
    this.stmt(
      'UPDATE media_assets SET binding_version=lower(hex(randomblob(16))) WHERE page_id=?',
    ).run(pageId);
    this.stmt(
      "UPDATE sync_jobs SET status='completed',updated_at=? WHERE job_type IN('mirror_asset','analyze_asset') AND status='queued' AND target_id IN(SELECT block_id FROM media_assets WHERE page_id=?)",
    ).run(new Date().toISOString(), pageId);
  }
  private retireUnneeded(): void {
    this.stmt(
      `UPDATE sync_jobs SET status='completed',updated_at=? WHERE job_type IN ('mirror_asset','analyze_asset') AND status='queued'
      AND NOT EXISTS(SELECT 1 FROM media_assets m JOIN sources s USING(page_id) JOIN data_sources d USING(data_source_id)
      WHERE m.block_id=sync_jobs.target_id AND s.status='active' AND d.enabled=1 AND (
        (sync_jobs.job_type='mirror_asset' AND m.blob_sha256 IS NULL AND m.mirror_eligible=1)
        OR (sync_jobs.job_type='analyze_asset' AND m.blob_sha256 IS NOT NULL AND m.modality<>'file')))`,
    ).run(new Date().toISOString());
  }
}
