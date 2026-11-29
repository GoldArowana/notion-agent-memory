import { normalizeId, type PageSnapshot } from '../domain/types.js';
import { isPageUnavailable } from '../notion/api-client.js';
import { propertiesHash } from '../notion/block-mapper.js';
import type { SqliteStore } from '../storage/sqlite-store.js';

interface ListedPage {
  id: string;
  last_edited_time: string;
  properties_hash?: string;
}

interface ReadOptions {
  sourceId?: string;
  reuseSubtrees?: boolean;
  listing?: ListedPage;
  minimumEditedTime?: string;
}

export interface SyncApi {
  validateSchema(sourceId?: string): Promise<void | string>;
  listPages(
    since: string | null,
    sourceId?: string,
    inventory?: boolean,
  ): AsyncIterable<ListedPage>;
  getPage(
    id: string,
    options?: { previous?: PageSnapshot; sourceId?: string },
  ): Promise<PageSnapshot>;
}

export type SyncMode = 'incremental' | 'full' | 'tombstone_sweep';
export interface SyncInput {
  mode?: SyncMode;
  page_id?: string;
  data_source_id?: string;
  force_full?: boolean;
}
export interface SyncResult {
  mode: SyncMode | 'page';
  pagesScanned: number;
  pagesSkippedUnchanged: number;
  pagesUpdated: number;
  pagesDeferred: number;
  pagesArchivedTombstoned: number;
  edgesIndexed: number;
  durationMs: number;
  indexed: number;
  archived: number;
  last_synced_edited_time: string | null;
}

const OVERLAP_MS = 60_000;

function serialized<T>(
  locks: Map<string, Promise<void>>,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  const running = (locks.get(id) ?? Promise.resolve()).then(work);
  const tail = running.then(
    () => {},
    () => {},
  );
  locks.set(id, tail);
  return running.finally(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
}

/** Per-source scans coordinate checkpointing. Page locks are shared with foreground mutations. */
export class SyncEngine {
  private readonly sourceLocks = new Map<string, Promise<void>>();
  private readonly pageLocks = new Map<string, Promise<void>>();
  private readonly inventories = new Set<Map<string, string>>();

  constructor(
    private readonly store: SqliteStore,
    private readonly api: SyncApi,
  ) {}

  withPage<T>(pageId: string, work: () => Promise<T>): Promise<T> {
    const id = normalizeId(pageId);
    const protect = () => {
      for (const candidates of this.inventories) candidates.delete(id);
    };
    return serialized(this.pageLocks, id, async () => {
      protect();
      try {
        return await work();
      } finally {
        // An inventory can also start while a foreground operation is awaiting Notion.
        protect();
      }
    });
  }

  private async readPage(
    id: string,
    stats: SyncResult,
    registered: ReadonlySet<string>,
    { sourceId, reuseSubtrees = false, listing, minimumEditedTime }: ReadOptions,
  ): Promise<boolean> {
    const cached = this.store.pageFingerprint(id);
    const revision = cached?.revision ?? this.store.pageRevision(id);
    if (
      reuseSubtrees &&
      listing?.properties_hash &&
      cached?.status === 'active' &&
      sourceId === cached.data_source_id &&
      Date.parse(listing.last_edited_time) === Date.parse(cached.last_edited_time) &&
      listing.properties_hash === cached.properties_hash
    ) {
      stats.pagesSkippedUnchanged++;
      return true;
    }
    const previous =
      reuseSubtrees && cached?.status === 'active' && cached.data_source_id === sourceId
        ? this.store.getPage(id)
        : null;
    const sourceHint = sourceId ?? cached?.data_source_id;
    let page: PageSnapshot;
    try {
      page = await this.api.getPage(id, {
        ...(sourceHint ? { sourceId: sourceHint } : {}),
        ...(previous ? { previous } : {}),
      });
    } catch (error) {
      if (!isPageUnavailable(error)) throw error;
      const { archived, applied } = this.store.commitSyncRead(id, revision, null);
      stats.pagesArchivedTombstoned += archived;
      if (!applied) stats.pagesDeferred++;
      return applied;
    }
    if (
      normalizeId(page.source.page_id) !== id ||
      !registered.has(normalizeId(page.source.data_source_id))
    ) {
      throw new Error('Unexpected page or data source in sync response');
    }
    const active = page.source.status === 'active';
    const owner = normalizeId(page.source.data_source_id);
    const sameOwner = owner === sourceId;
    const minimum = Math.max(
      minimumEditedTime ? Date.parse(minimumEditedTime) : -Infinity,
      sameOwner && listing ? Date.parse(listing.last_edited_time) : -Infinity,
      cached?.data_source_id === owner ? Date.parse(cached.last_edited_time) : -Infinity,
    );
    const observedTime = Date.parse(page.source.last_edited_time);
    if (observedTime < minimum) {
      if (!listing) throw new Error('Page metadata is behind the latest observed edit');
      this.store.jobs.enqueue({
        job_type: 'sync_page',
        target_id: id,
        priority: 80,
        payload: { minimum_edited_time: new Date(minimum).toISOString() },
      });
      stats.pagesDeferred++;
      return false;
    }
    // Persist the GET's own observation. A query and a GET can see different edits
    // at the same timestamp; using the query hash would hide a later change.
    const applied = this.store.commitSyncRead(id, revision, active ? page : null);
    if (!applied.applied) {
      // Another process committed while we awaited Notion. Keep its newer snapshot.
      stats.pagesDeferred++;
      return false;
    }
    stats.pagesArchivedTombstoned += applied.archived;
    stats.edgesIndexed += applied.edges;
    if (active) stats.pagesUpdated++;
    if (
      active &&
      sameOwner &&
      listing?.properties_hash &&
      observedTime === Date.parse(listing.last_edited_time) &&
      (page.listing_properties_hash ?? propertiesHash(page.source.raw_properties)) !==
        listing.properties_hash
    ) {
      this.store.jobs.enqueue({ job_type: 'sync_page', target_id: id, priority: 80 });
      stats.pagesDeferred++;
      return false;
    }
    return true;
  }

  private async scan(
    sourceId: string,
    requested: SyncMode,
    stats: SyncResult,
    registered: ReadonlySet<string>,
  ) {
    // Re-read the checkpoint *after* acquiring the lock; another scan may have advanced it.
    const source = this.store.dataSources().find((r) => r.data_source_id === sourceId);
    if (!source) throw new Error('Data source is not registered');
    const schema = await this.api.validateSchema(sourceId);
    const inventoryOnly = requested === 'tombstone_sweep';
    const schemaChanged = typeof schema === 'string' && schema !== source.schema_hash;
    const full = !inventoryOnly && (requested === 'full' || !source.watermark_iso || schemaChanged);
    const candidates = full || inventoryOnly ? this.store.activeInventory(sourceId) : undefined;
    if (candidates) {
      // An already-running page read/write could complete between inventory and archival.
      for (const pageId of this.pageLocks.keys()) candidates.delete(pageId);
      this.inventories.add(candidates);
    }
    let watermark = source.watermark_iso;
    const ties = new Set(source.watermark_page_ids);
    let converged = true;
    const seen = new Set<string>();
    try {
      const since =
        !full && !inventoryOnly && watermark
          ? new Date(Date.parse(watermark) - OVERLAP_MS).toISOString()
          : null;
      for await (const entry of this.api.listPages(since, sourceId, inventoryOnly)) {
        const id = normalizeId(entry.id);
        seen.add(id);
        stats.pagesScanned++;
        if (inventoryOnly) continue;
        const edited = new Date(entry.last_edited_time).toISOString();
        if (!watermark || edited > watermark) {
          watermark = edited;
          ties.clear();
        }
        if (edited === watermark) ties.add(id);
        const consistent = await this.withPage(id, () =>
          this.readPage(id, stats, registered, { sourceId, reuseSubtrees: !full, listing: entry }),
        );
        if (!consistent) converged = false;
      }
      // A thrown page/cursor error exits before archival or checkpoint advancement.
      stats.pagesArchivedTombstoned += this.store.finishSync(
        sourceId,
        {
          ...(!inventoryOnly && converged
            ? {
                watermark_iso: watermark,
                watermark_page_ids: [...ties].sort(),
                ...(typeof schema === 'string' ? { schema_hash: schema } : {}),
              }
            : {}),
          ...(candidates ? { last_full_reconcile_at: new Date().toISOString() } : {}),
        },
        candidates ? seen : undefined,
        candidates,
      );
      stats.indexed += seen.size;
      return full;
    } finally {
      if (candidates) this.inventories.delete(candidates);
    }
  }

  async sync(input: SyncInput = {}, minimumEditedTime?: string): Promise<SyncResult> {
    const start = performance.now();
    const mode = input.mode ?? (input.force_full ? 'full' : 'incremental');
    if (
      !['incremental', 'full', 'tombstone_sweep'].includes(mode) ||
      (input.force_full && mode !== 'full')
    )
      throw new Error('Conflicting sync mode');
    if (input.page_id && (mode === 'tombstone_sweep' || input.data_source_id))
      throw new Error('A targeted page refresh cannot also target a source inventory');
    const sources = this.store.dataSources();
    const registered = new Set(sources.map((r) => r.data_source_id));
    const filter = input.data_source_id ? normalizeId(input.data_source_id) : undefined;
    if (filter && !registered.has(filter)) throw new Error('Data source is not registered');
    const stats: SyncResult = {
      mode: input.page_id ? 'page' : mode,
      pagesScanned: 0,
      pagesSkippedUnchanged: 0,
      pagesUpdated: 0,
      pagesDeferred: 0,
      pagesArchivedTombstoned: 0,
      edgesIndexed: 0,
      durationMs: 0,
      indexed: 0,
      archived: 0,
      last_synced_edited_time: null,
    };
    if (input.page_id) {
      const id = normalizeId(input.page_id);
      stats.pagesScanned++;
      await this.withPage(id, () =>
        this.readPage(id, stats, registered, minimumEditedTime ? { minimumEditedTime } : {}),
      );
      stats.indexed = stats.pagesUpdated;
    } else {
      let allFull = true;
      for (const id of filter ? [filter] : registered) {
        const full = await serialized(this.sourceLocks, id, () =>
          this.scan(id, mode, stats, registered),
        );
        allFull &&= full;
      }
      if (allFull && registered.size && mode === 'incremental') stats.mode = 'full';
    }
    const checkpoint = filter ?? this.store.getState('data_source_id');
    stats.last_synced_edited_time =
      this.store.dataSources().find((r) => r.data_source_id === checkpoint)?.watermark_iso ?? null;
    stats.archived = stats.pagesArchivedTombstoned;
    stats.durationMs = Math.round(performance.now() - start);
    return stats;
  }
}
