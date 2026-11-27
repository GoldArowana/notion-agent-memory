import { runtimePatch } from './version.js';
import { MemoryError } from './domain/model.js';
import type { Config } from './config.js';
import { Store } from './local-store/store.js';
import { NotionClient } from './notion/client.js';
import { Reader } from './read/service.js';
import { Writer } from './write/service.js';
import { CommandWriteSource } from './write/command-source.js';
import { originForCachePath } from './write/origin.js';

export class App {
  readonly store: Store | undefined;
  readonly reader: Reader | undefined;
  readonly writer: Writer | undefined;
  readonly shutdown = new AbortController();
  constructor(readonly config: Config) {
    if (config.token && config.rootId && config.dataSourceId) {
      this.store = new Store(config.cachePath, config.binding);
      const notion = new NotionClient({
        token: config.token,
        rootId: config.rootId,
        dataSourceId: config.dataSourceId,
      });
      this.reader = new Reader(this.store, notion, config.ttlMs);
      if (config.writerCommand && config.writerAuthorityId)
        this.writer = new Writer(
          this.store,
          this.reader,
          new CommandWriteSource({
            command: config.writerCommand,
            originId: originForCachePath(config.cachePath),
            authorityId: config.writerAuthorityId,
            rootId: config.rootId,
            dataSourceId: config.dataSourceId,
          }),
        );
    }
  }
  requireReader(): Reader {
    if (!this.reader)
      throw new MemoryError(
        'CONFIG',
        'Notion is not configured. Set the three Notion environment variables for a dedicated test source.',
      );
    return this.reader;
  }
  requireWriter(): Writer {
    this.requireReader();
    if (!this.config.writes)
      throw new MemoryError(
        'CONFIG',
        'Writes are disabled. Enable only after authorizing the dedicated source.',
      );
    if (!this.writer)
      throw new MemoryError(
        'CONFIG',
        'All new writes require the configured single writer authority; direct local execution is disabled.',
      );
    return this.writer;
  }
  status() {
    return {
      configured: !!this.reader,
      writesEnabled: !!this.writer && this.config.writes,
      writeRoute: this.writer ? 'single-authority-command' : 'disabled',
      writerAuthorityId: this.config.writerAuthorityId ?? null,
      originId: this.writer ? originForCachePath(this.config.cachePath) : null,
      transport: 'stdio',
      ...(this.reader
        ? this.reader.status()
        : { stale: true, lastSuccessfulRefresh: null, snapshotVersion: 0, error: 'CONFIG' }),
      // Fixed code marker: reader data can never supply or override this value.
      runtimePatch,
    };
  }
  async close(): Promise<void> {
    this.shutdown.abort();
    await this.reader?.quiesce();
    await this.writer?.quiesce();
    this.store?.close();
  }
}
