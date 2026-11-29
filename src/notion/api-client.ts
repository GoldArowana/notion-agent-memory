import { DefinitiveWriteError, normalizeId, UncertainWriteError } from '../domain/types.js';
import type { Block, MediaAsset, PageFields, PageSnapshot } from '../domain/types.js';
import {
  mapBlock,
  mapPage,
  toNotionBlock,
  toNotionProperties,
  validateSchema,
  type PropertySchema,
} from './block-mapper.js';

interface ClientOptions {
  token: string;
  dataSourceId: string;
  rootId?: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid object in Notion response');
  }
  return value as Json;
}

function editTime(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    throw new Error('Missing or invalid page edit time');
  return value;
}

function idOf(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Missing ID in Notion response');
  return normalizeId(value);
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`Notion returned HTTP ${status}`);
  }
}

/** Serializes admission only. Requests themselves run concurrently, up to the active limit. */
class RateLimiter {
  private tokens = 3;
  private rate = 3;
  private concurrency = 3;
  private active = 0;
  private updated: number;
  private blockedUntil = 0;
  private queue = Promise.resolve();
  private wake: (() => void) | undefined;

  constructor(
    private now: () => number,
    private sleep: (ms: number) => Promise<void>,
  ) {
    this.updated = now();
  }

  private async admit() {
    for (;;) {
      if (this.active >= this.concurrency) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        continue;
      }
      const now = this.now();
      this.tokens = Math.min(3, this.tokens + (Math.max(0, now - this.updated) * this.rate) / 1000);
      this.updated = Math.max(this.updated, now);
      const delay = Math.max(this.blockedUntil - now, ((1 - this.tokens) * 1000) / this.rate);
      if (delay > 0) {
        await this.sleep(Math.ceil(delay));
        continue;
      }
      this.tokens--;
      this.active++;
      return;
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const admission = this.queue.then(() => this.admit());
    this.queue = admission.catch(() => {});
    await admission;
    try {
      return await task();
    } finally {
      this.active--;
      this.wake?.();
      this.wake = undefined;
    }
  }

  throttle(delay: number) {
    this.rate = Math.max(0.5, this.rate / 2);
    this.concurrency = Math.max(1, this.concurrency - 1);
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + delay);
    this.updated = this.blockedUntil;
    this.tokens = 1;
  }

  success() {
    if (this.now() < this.blockedUntil) return;
    this.rate = Math.min(3, this.rate + 0.15);
    this.concurrency = Math.min(3, this.concurrency + 1);
  }
}

export class NotionApiClient {
  private readonly dataSourceId: string;
  private readonly rootId: string | undefined;
  private readonly send: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly limiter: RateLimiter;
  private schema: PropertySchema | undefined;

  constructor(private options: ClientOptions) {
    this.dataSourceId = normalizeId(options.dataSourceId);
    this.rootId = options.rootId ? normalizeId(options.rootId) : undefined;
    this.send = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.limiter = new RateLimiter(this.now, this.sleep);
  }

  private backoff(attempt: number, header: string | null): number {
    let retryAfter = 0;
    if (header) {
      const seconds = Number(header);
      retryAfter = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - this.now();
    }
    return (
      Math.max(Number.isFinite(retryAfter) ? retryAfter : 0, 250 * 2 ** attempt) +
      Math.floor(this.random() * 200)
    );
  }

  private async request(
    path: string,
    method = 'GET',
    body?: Json,
    mutation = false,
  ): Promise<Json> {
    const payload = body ? JSON.stringify(body) : undefined;
    if (payload && Buffer.byteLength(payload) > 500_000) {
      throw new DefinitiveWriteError('Notion payload exceeds 500 KB');
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.limiter.run(async () => {
          const response = await this.send(`https://api.notion.com/v1/${path}`, {
            method,
            headers: {
              Authorization: `Bearer ${this.options.token}`,
              'Notion-Version': '2025-09-03',
              'Content-Type': 'application/json',
            },
            ...(payload === undefined ? {} : { body: payload }),
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            if (response.status === 429) {
              this.limiter.throttle(this.backoff(attempt, response.headers.get('Retry-After')));
            }
            await response.body?.cancel().catch(() => {});
            throw new HttpError(response.status);
          }
          const result = object(await response.json());
          this.limiter.success();
          return result;
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 429 && attempt < 4) continue;
        if (mutation) {
          if (
            error instanceof HttpError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408
          ) {
            throw new DefinitiveWriteError(error.message, { cause: error });
          }
          throw new UncertainWriteError('Notion mutation outcome is unknown', { cause: error });
        }
        if (
          attempt >= 4 ||
          (error instanceof HttpError && error.status < 500 && error.status !== 408)
        )
          throw error;
        await this.sleep(this.backoff(attempt, null));
      }
    }
  }

  private async loadSchema(): Promise<PropertySchema> {
    const dataSource = await this.request(`data_sources/${this.dataSourceId}`);
    if (idOf(dataSource.id) !== this.dataSourceId || dataSource.in_trash === true) {
      throw new Error('Invalid or trashed Notion data source');
    }
    if (this.rootId) {
      let parent = dataSource.database_parent;
      if (!parent) {
        const databaseId = idOf(object(dataSource.parent).database_id);
        parent = (await this.request(`databases/${databaseId}`)).parent;
      }
      const location = object(parent);
      if (location.type !== 'page_id' || idOf(location.page_id) !== this.rootId) {
        throw new Error('Notion database is outside the configured root page');
      }
    }
    return validateSchema(dataSource);
  }

  async validateSchema(): Promise<void> {
    this.schema = undefined;
    this.schema = await this.loadSchema();
  }

  private async currentSchema(): Promise<PropertySchema> {
    return (this.schema ??= await this.loadSchema());
  }

  private async *pages(fetchPage: (cursor: string | null) => Promise<Json>): AsyncGenerator<Json> {
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const page = await fetchPage(cursor);
      if (page.request_status && object(page.request_status).type === 'incomplete') {
        throw new Error('Notion returned an incomplete query; sync cannot advance');
      }
      if (!Array.isArray(page.results) || typeof page.has_more !== 'boolean') {
        throw new Error('Invalid Notion pagination response');
      }
      for (const row of page.results) yield object(row);
      if (!page.has_more) return;
      if (typeof page.next_cursor !== 'string' || !page.next_cursor || seen.has(page.next_cursor)) {
        throw new Error('Notion returned an invalid or repeated pagination cursor');
      }
      cursor = page.next_cursor;
      seen.add(cursor);
    }
  }

  async *listPages(since: string | null): AsyncGenerator<{ id: string; last_edited_time: string }> {
    await this.currentSchema();
    const query: Json = {
      page_size: 100,
      sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
    };
    if (since)
      query.filter = { timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } };
    for await (const row of this.pages((cursor) =>
      this.request(
        `data_sources/${this.dataSourceId}/query`,
        'POST',
        cursor ? { ...query, start_cursor: cursor } : query,
      ),
    )) {
      if (row.object === 'data_source' || row.object === 'database') continue;
      if (row.object !== 'page')
        throw new Error('Unrecognized result from Notion data source query');
      yield { id: idOf(row.id), last_edited_time: editTime(row.last_edited_time) };
    }
  }

  private async pageMetadata(id: string): Promise<Json> {
    const page = await this.request(`pages/${id}`);
    const parent = object(page.parent);
    if (
      idOf(page.id) !== id ||
      parent.type !== 'data_source_id' ||
      idOf(parent.data_source_id) !== this.dataSourceId
    ) {
      throw new Error('Page is outside the configured data source');
    }
    editTime(page.last_edited_time);
    return page;
  }

  async getPage(pageId: string): Promise<PageSnapshot> {
    const id = normalizeId(pageId);
    const schema = await this.currentSchema();
    const page = await this.pageMetadata(id);
    const blocks: Block[] = [];
    const media: MediaAsset[] = [];
    const visited = new Set([id]);
    const walk = async (parent: string, top: boolean) => {
      let position = 0;
      for await (const raw of this.pages((cursor) => {
        const query = new URLSearchParams({ page_size: '100' });
        if (cursor) query.set('start_cursor', cursor);
        return this.request(`blocks/${parent}/children?${query}`);
      })) {
        const blockId = idOf(raw.id);
        if (visited.has(blockId)) throw new Error('Duplicate block in Notion block tree');
        visited.add(blockId);
        const { block, asset } = mapBlock(raw, id, top ? null : parent, position++);
        blocks.push(block);
        if (asset) media.push(asset);
        // Keep references at their local position, and index descendants only at their owner.
        const syncedCopy = raw.type === 'synced_block' && block.rich_metadata.synced_from != null;
        if (
          raw.has_children === true &&
          raw.type !== 'child_page' &&
          raw.type !== 'child_database' &&
          !syncedCopy
        ) {
          await walk(blockId, false);
        }
      }
    };
    if (!(page.in_trash || page.archived)) await walk(id, true);
    return mapPage(
      page,
      this.dataSourceId,
      schema,
      blocks,
      media,
      new Date(this.now()).toISOString(),
    );
  }

  private async prepare(fields: PageFields) {
    try {
      const properties = toNotionProperties(fields, await this.currentSchema());
      const children = (fields.blocks ?? []).map(toNotionBlock);
      if (children.length > 100) throw new Error('Notion supports up to 100 blocks per write');
      return { properties, children };
    } catch (error) {
      throw new DefinitiveWriteError(
        error instanceof Error ? error.message : 'Invalid native write',
        { cause: error },
      );
    }
  }

  async createPage(fields: PageFields): Promise<{ id: string }> {
    const { properties, children } = await this.prepare(fields);
    const result = await this.request(
      'pages',
      'POST',
      {
        parent: { type: 'data_source_id', data_source_id: this.dataSourceId },
        properties,
        children,
      },
      true,
    );
    try {
      return { id: idOf(result.id) };
    } catch (error) {
      throw new UncertainWriteError('Notion accepted the page but returned no usable ID', {
        cause: error,
      });
    }
  }

  async updatePage(pageId: string, fields: PageFields): Promise<{ id: string }> {
    const id = normalizeId(pageId);
    const { properties, children } = await this.prepare(fields);
    let propertiesWritten = false;
    try {
      if (Object.keys(properties).length) {
        await this.request(`pages/${id}`, 'PATCH', { properties }, true);
        propertiesWritten = true;
      }
      if (children.length) await this.request(`blocks/${id}/children`, 'PATCH', { children }, true);
      return { id };
    } catch (error) {
      if (propertiesWritten)
        throw new UncertainWriteError('Page properties changed; verify appended blocks', {
          cause: error,
        });
      throw error;
    }
  }

  async archivePage(pageId: string): Promise<{ id: string }> {
    const id = normalizeId(pageId);
    await this.request(`pages/${id}`, 'PATCH', { in_trash: true }, true);
    return { id };
  }
}
