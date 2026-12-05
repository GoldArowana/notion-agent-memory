import type { SqliteStore } from '../storage/sqlite-store.js';
import type { SyncEngine } from './sync-engine.js';

export type AutoSyncResult =
  | { synced: true; reason: 'synced' }
  | { synced: false; reason: 'disabled' | 'fresh' }
  | { synced: false; reason: 'degraded'; error: string };

/** Bounds each caller's wait while allowing a shared scan to finish and warm the cache. */
export class AutoSyncCoordinator {
  private inFlight: Promise<AutoSyncResult> | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly service: Pick<SyncEngine, 'sync'>,
    private readonly staleSeconds: number,
  ) {}

  async ensureFresh(
    options: { force?: boolean; timeoutMs?: number } = {},
  ): Promise<AutoSyncResult> {
    if (!options.force && this.staleSeconds <= 0) return { synced: false, reason: 'disabled' };
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!this.inFlight) {
        if (!options.force) {
          const timestamp = this.store.lastContentSyncAt();
          const age = timestamp ? Date.now() - Date.parse(timestamp) : Infinity;
          if (age >= 0 && age < this.staleSeconds * 1000) return { synced: false, reason: 'fresh' };
        }
        this.inFlight = this.refresh().finally(() => {
          this.inFlight = undefined;
        });
      }
      const deadline = new Promise<AutoSyncResult>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              synced: false,
              reason: 'degraded',
              error: 'Notion sync timed out. Serving cached context.',
            }),
          options.timeoutMs ?? 8000,
        );
      });
      return await Promise.race([this.inFlight, deadline]);
    } catch {
      // Upstream exception text may contain credentials or arbitrary remote content.
      return {
        synced: false,
        reason: 'degraded',
        error: 'Notion sync failed. Serving cached context.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async refresh(): Promise<AutoSyncResult> {
    try {
      const result = await this.service.sync({ mode: 'incremental' });
      if (result.pagesDeferred > 0) {
        return {
          synced: false,
          reason: 'degraded',
          error: 'Notion sync deferred some pages. Serving cached context.',
        };
      }
      this.store.setState('last_auto_sync_at', new Date().toISOString());
      return { synced: true, reason: 'synced' };
    } catch {
      // Upstream exception text may contain credentials or arbitrary remote content.
      return {
        synced: false,
        reason: 'degraded',
        error: 'Notion sync failed. Serving cached context.',
      };
    }
  }
}
