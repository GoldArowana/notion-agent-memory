import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Extraction } from '../ai/provider.js';
import type { StoredAsset, LocalAsset } from './asset-store.js';
import { replaceAssetChunks } from './content-chunks.js';
import { transaction } from './transaction.js';
import { CompanionJournal } from './companion-journal.js';

export interface CachedExtraction extends Extraction {
  blob_sha256: string;
  extracted_at: string;
  revision: number;
}

const visible = `JOIN sources s USING(page_id) JOIN active_data_sources d USING(data_source_id)
  WHERE s.status='active'`;

export class PerceptionStore {
  readonly companions: CompanionJournal;
  private readonly statements = new Map<string, StatementSync>();
  private stmt(sql: string): StatementSync {
    let q = this.statements.get(sql);
    if (!q) {
      q = this.db.prepare(sql);
      this.statements.set(sql, q);
    }
    return q;
  }
  constructor(private readonly db: DatabaseSync) {
    this.companions = new CompanionJournal(db);
  }

  revision(sha: string): number | null {
    const row = this.stmt('SELECT revision FROM blob_ai_extractions WHERE blob_sha256=?').get(sha);
    return row ? Number(row.revision) : null;
  }

  get(sha: string): CachedExtraction | null {
    const row = this.stmt('SELECT * FROM blob_ai_extractions WHERE blob_sha256=?').get(sha);
    if (!row) return null;
    const { structured_segments_json, extracted_tags_json, ...rest } = row;
    return {
      ...rest,
      structured_segments: JSON.parse(String(structured_segments_json)),
      extracted_tags: JSON.parse(String(extracted_tags_json)),
    } as CachedExtraction;
  }

  claim(sha: string, token: string, nowMs: number): boolean {
    return (
      this.stmt(
        `INSERT INTO blob_ai_leases(blob_sha256,token,expires_at) VALUES (?,?,?)
      ON CONFLICT(blob_sha256) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
      WHERE blob_ai_leases.expires_at<=?`,
      ).run(sha, token, nowMs + 60_000, nowMs).changes === 1
    );
  }

  renew(sha: string, token: string, nowMs: number): boolean {
    return (
      this.stmt(
        'UPDATE blob_ai_leases SET expires_at=? WHERE blob_sha256=? AND token=? AND expires_at>?',
      ).run(nowMs + 60_000, sha, token, nowMs).changes === 1
    );
  }

  release(sha: string, token: string): void {
    this.stmt('DELETE FROM blob_ai_leases WHERE blob_sha256=? AND token=?').run(sha, token);
  }

  /** Unlike the renewable lease, a dispatched request survives a crash until its result is known. */
  dispatchId(sha: string): string | null {
    const row = this.stmt('SELECT token FROM blob_ai_dispatches WHERE blob_sha256=?').get(sha);
    return row ? String(row.token) : null;
  }

  recoverableDispatchId(sha: string): string | null {
    const abandoned = this.stmt(
      `SELECT d.token FROM blob_ai_dispatches d WHERE d.blob_sha256=?
      AND NOT EXISTS(SELECT 1 FROM blob_ai_leases l WHERE l.blob_sha256=d.blob_sha256 AND l.token=d.token AND l.expires_at>?)`,
    ).get(sha, Date.now());
    return abandoned ? String(abandoned.token) : null;
  }

  beginDispatch(sha: string, token: string, expectedDispatchId: string | null): boolean {
    return transaction(this.db, () => {
      if (!this.ownsLease(sha, token) || this.dispatchId(sha) !== expectedDispatchId) return false;
      this.stmt(
        `INSERT INTO blob_ai_dispatches(blob_sha256,token) VALUES(?,?)
        ON CONFLICT(blob_sha256) DO UPDATE SET token=excluded.token`,
      ).run(sha, token);
      return true;
    });
  }

  private ownsLease(sha: string, token: string): boolean {
    return !!this.stmt(
      'SELECT 1 FROM blob_ai_leases WHERE blob_sha256=? AND token=? AND expires_at>?',
    ).get(sha, token, Date.now());
  }

  private currentBinding(asset: StoredAsset) {
    return this.stmt(
      `SELECT a.ai_revision FROM media_assets a ${visible} AND a.asset_id=? AND a.binding_version=? AND a.blob_sha256=?`,
    ).get(asset.asset_id, asset.binding_version, asset.blob_sha256);
  }

  private attach(asset: StoredAsset, cached: CachedExtraction): number {
    const n = replaceAssetChunks(this.db, asset, cached);
    this.stmt(
      `UPDATE media_assets SET processing_status='indexed',ai_revision=?,last_error=NULL,updated_at=? WHERE asset_id=?`,
    ).run(cached.revision, new Date().toISOString(), asset.asset_id);
    return n;
  }

  /** Use inside page synchronization when restoring/moving an already indexed blob. */
  restoreInTransaction(expected: StoredAsset): boolean {
    if (!expected.blob_sha256) return false;
    const cached = this.get(expected.blob_sha256);
    if (!cached) return false;
    this.attach(expected, cached);
    return true;
  }

  isStale(asset: StoredAsset): boolean {
    return !!this.stmt('SELECT 1 FROM blob_ai_extractions WHERE blob_sha256=? AND revision<>?').get(
      asset.blob_sha256,
      asset.ai_revision,
    );
  }

  restoreStaleInTransaction(): void {
    const rows = this.stmt(
      `SELECT a.* FROM media_assets a JOIN blob_ai_extractions e ON a.blob_sha256=e.blob_sha256 ${visible}
      AND a.ai_revision<>e.revision`,
    ).all() as unknown as StoredAsset[];
    for (const asset of rows) this.restoreInTransaction(asset);
  }

  applyCached(expected: StoredAsset): number | null {
    return transaction(this.db, () => {
      const binding = this.currentBinding(expected);
      if (!expected.blob_sha256 || !binding) return null;
      if (
        binding.ai_revision !== null &&
        binding.ai_revision === this.revision(expected.blob_sha256)
      )
        return 0;
      const cached = this.get(expected.blob_sha256);
      return cached ? this.attach(expected, cached) : null;
    });
  }

  commit(expected: StoredAsset, token: string, extraction: Extraction): number | null {
    return transaction(this.db, () => {
      if (!expected.blob_sha256 || !this.currentBinding(expected)) return null;
      return this.publish(expected.blob_sha256, token, extraction, expected);
    });
  }

  commitLocal(expected: LocalAsset, token: string, extraction: Extraction): number | null {
    return transaction(this.db, () => {
      if (
        !this.stmt(
          `SELECT 1 FROM local_asset_ingests l ${visible} AND l.asset_id=? AND l.blob_sha256=?`,
        ).get(expected.asset_id, expected.blob_sha256)
      )
        return null;
      return this.publish(expected.blob_sha256, token, extraction);
    });
  }

  private publish(
    sha: string,
    token: string,
    result: Extraction,
    target?: StoredAsset,
  ): number | null {
    if (!this.ownsLease(sha, token) || this.dispatchId(sha) !== token) return null;
    const now = new Date().toISOString();
    const { revision } = this.stmt(
      `INSERT INTO blob_ai_extractions(blob_sha256,modality,provider_model,summary,full_text,structured_segments_json,extracted_tags_json,extracted_at,revision)
      VALUES (?,?,?,?,?,?,?,?,1) ON CONFLICT(blob_sha256) DO UPDATE SET modality=excluded.modality,
      provider_model=excluded.provider_model, summary=excluded.summary,full_text=excluded.full_text,
      structured_segments_json=excluded.structured_segments_json,extracted_tags_json=excluded.extracted_tags_json,
      extracted_at=excluded.extracted_at,revision=revision+1 RETURNING revision`,
    ).get(
      sha,
      result.modality,
      result.provider_model,
      result.summary,
      result.full_text,
      JSON.stringify(result.structured_segments),
      JSON.stringify(result.extracted_tags),
      now,
    )!;
    const cached: CachedExtraction = {
      ...result,
      blob_sha256: sha,
      extracted_at: now,
      revision: Number(revision),
    };
    const previous = this.stmt(
      `SELECT a.* FROM media_assets a ${visible} AND a.blob_sha256=? AND a.ai_revision IS NOT NULL`,
    ).all(sha) as unknown as StoredAsset[];
    let n = 0;
    for (const asset of previous)
      if (asset.asset_id !== target?.asset_id) n += this.attach(asset, cached);
    if (target) n += this.attach(target, cached);
    this.stmt('DELETE FROM blob_ai_dispatches WHERE blob_sha256=? AND token=?').run(sha, token);
    return n;
  }

  markFailed(expected: StoredAsset, reason: string): void {
    this.stmt(
      `UPDATE media_assets SET processing_status=CASE WHEN ai_revision IS NULL THEN 'failed' ELSE 'indexed' END,
      last_error=?,updated_at=? WHERE asset_id=? AND binding_version=? AND blob_sha256=?
      AND page_id IN(SELECT s.page_id FROM sources s JOIN active_data_sources USING(data_source_id) WHERE s.status='active')`,
    ).run(
      reason.slice(0, 512),
      new Date().toISOString(),
      expected.asset_id,
      expected.binding_version,
      expected.blob_sha256,
    );
  }
}
