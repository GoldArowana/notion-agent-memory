import {
  canonicalHash,
  DefinitiveWriteError,
  normalizeId,
  UncertainWriteError,
} from '../domain/types.js';
import type {
  MediaAsset,
  Modality,
  NativeCreateFields,
  PageFields,
  PageSnapshot,
} from '../domain/types.js';
import {
  assetLocationIdentity,
  mapPage,
  propertiesHash,
  contentBlockToAst,
  toNotionProperties,
  validateSchema,
  type PropertySchema,
} from './block-mapper.js';

import { readPageTree } from './page-tree.js';
import { actorId, actorKind, type ActorKind } from '../security/memory-trust.js';
import { hasPageProperties } from './memory-properties.js';
import { astFromBlocks, type AstBlock } from './ast.js';
import { parseMarkdown } from './markdown-codec.js';
import {
  planReconciliation,
  applyReconciliation,
  type ReconcileStats,
  type InsertPosition,
} from './block-reconciler.js';
import { appendPrepared, prepareInsertion, type InsertTree } from './block-insertion.js';

function insertionStats(trees: InsertTree[]): ReconcileStats {
  const pending = [...trees];
  let blocksInserted = 0;
  while (pending.length) {
    const tree = pending.pop()!;
    blocksInserted += tree.count;
    for (const child of tree.descendants) pending.push(child);
  }
  return { blocksInserted, blocksDeleted: 0, blocksUpdated: 0, blocksUnchanged: 0 };
}

interface ClientOptions {
  token: string;
  dataSourceId: string;
  rootId?: string;
  extraDataSourceIds?: readonly string[];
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

function inTrash(item: Json): boolean {
  return item.in_trash === true || item.archived === true || item.is_archived === true;
}

class PageUnavailableError extends Error {}
class QueryLimitError extends Error {}

export async function* notionPages(
  fetchPage: (cursor: string | null) => Promise<Json>,
  onLimit?: () => void,
): AsyncGenerator<Json> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page = await fetchPage(cursor);
    if (page.request_status && object(page.request_status).type === 'incomplete') {
      if (object(page.request_status).incomplete_reason !== 'query_result_limit_reached')
        throw new Error('Notion returned an incomplete query; sync cannot advance');
      if (!onLimit) throw new QueryLimitError('Notion query exceeded the per-query limit');
      onLimit();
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

/** Only authoritative page metadata responses can retire a previously indexed page. */
export function isPageUnavailable(error: unknown): boolean {
  return error instanceof PageUnavailableError;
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

type TransportOptions = Pick<ClientOptions, 'token' | 'fetch' | 'now' | 'sleep' | 'random'>;

class NotionTransport {
  private readonly send: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly limiter: RateLimiter;
  constructor(private options: TransportOptions) {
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

  async request(
    path: string,
    method = 'GET',
    body?: Json,
    mutation = false,
    beforeSend?: () => void,
  ): Promise<Json> {
    const payload = body ? JSON.stringify(body) : undefined;
    if (payload && Buffer.byteLength(payload) > 500_000) {
      throw new DefinitiveWriteError('Notion payload exceeds 500 KB');
    }
    for (let attempt = 0; ; attempt++) {
      let dispatched = false;
      try {
        return await this.limiter.run(async () => {
          beforeSend?.();
          dispatched = true;
          const response = await this.send(`https://api.notion.com/v1/${path}`, {
            method,
            headers: {
              Authorization: `Bearer ${this.options.token}`,
              'Notion-Version': '2026-03-11',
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
          if (!dispatched)
            throw error instanceof DefinitiveWriteError
              ? error
              : new DefinitiveWriteError('Write precondition changed before dispatch', {
                  cause: error,
                });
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
}

/** Each client owns its token, retry policy and shared rate-limiter queue. */
export function createNotionRequest(options: TransportOptions) {
  const transport = new NotionTransport(options);
  return transport.request.bind(transport);
}

export class NotionApiClient {
  private readonly dataSourceId: string;
  private readonly rootId: string | undefined;
  private readonly now: () => number;
  private readonly sources: Set<string>;
  private readonly schemas = new Map<string, { properties: PropertySchema; hash: string }>();
  private readonly actorTypes = new Map<string, ActorKind>();
  private readonly request: ReturnType<typeof createNotionRequest>;

  constructor(options: ClientOptions) {
    this.dataSourceId = normalizeId(options.dataSourceId);
    this.sources = new Set([
      this.dataSourceId,
      ...(options.extraDataSourceIds ?? []).map(normalizeId),
    ]);
    this.rootId = options.rootId ? normalizeId(options.rootId) : undefined;
    this.now = options.now ?? Date.now;
    this.request = createNotionRequest(options);
  }

  private async loadSchema(sourceId: string) {
    if (!this.sources.has(sourceId)) throw new Error('Unknown Notion data source');
    const dataSource = await this.request(`data_sources/${sourceId}`);
    if (idOf(dataSource.id) !== sourceId || dataSource.in_trash === true) {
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
    const schema = {
      properties: validateSchema(dataSource),
      hash: canonicalHash(dataSource.properties),
    };
    this.schemas.set(sourceId, schema);
    return schema;
  }

  async validateSchema(sourceId = this.dataSourceId): Promise<string> {
    const id = normalizeId(sourceId);
    this.schemas.delete(id);
    return (await this.loadSchema(id)).hash;
  }

  private async currentSchema(sourceId = this.dataSourceId): Promise<PropertySchema> {
    return (this.schemas.get(sourceId) ?? (await this.loadSchema(sourceId))).properties;
  }

  async *listPages(
    since: string | null,
    sourceId = this.dataSourceId,
    inventory = false,
  ): AsyncGenerator<{ id: string; last_edited_time: string; properties_hash?: string }> {
    const source = normalizeId(sourceId);
    if (this.rootId) await this.validateSchema(source);
    else await this.currentSchema(source);
    const path = `data_sources/${source}/query` + (inventory ? '?filter_properties=title' : '');
    const query: Json = {
      page_size: 100,
      sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
    };
    if (since)
      query.filter = { timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } };
    // A capped edit-time query restarts in creation order. Compare observations
    // across both passes and their overlapping windows without retaining page bodies.
    const versions = new Map<string, string>();
    for await (const row of this.queryRows(path, query)) {
      if (row.object === 'data_source' || row.object === 'database') continue;
      if (row.object !== 'page')
        throw new Error('Unrecognized result from Notion data source query');
      if (inTrash(row)) continue;
      const id = idOf(row.id);
      const last_edited_time = editTime(row.last_edited_time);
      const hash =
        !inventory && row.properties
          ? propertiesHash(await this.completeRelations(id, object(row.properties)))
          : undefined;
      // A projected inventory only needs membership. Without a usable properties
      // snapshot an incremental listing cannot prove an equal-timestamp row is unchanged.
      if (inventory || hash !== undefined) {
        const version = inventory ? '' : last_edited_time + '/' + hash;
        if (versions.get(id) === version) continue;
        versions.set(id, version);
      }
      yield { id, last_edited_time, ...(hash !== undefined ? { properties_hash: hash } : {}) };
    }
  }

  /** Restart a capped query with immutable, overlapping created-time windows. */
  private async *queryRows(path: string, query: Json): AsyncGenerator<Json> {
    const read = (body: Json, cursor: string | null) =>
      this.request(path, 'POST', cursor ? { ...body, start_cursor: cursor } : body);
    try {
      yield* notionPages((cursor) => read(query, cursor));
      return;
    } catch (error) {
      if (!(error instanceof QueryLimitError)) throw error;
    }
    let lower: string | undefined;
    for (;;) {
      let capped = false;
      let lastCreated: string | undefined;
      const body: Json = {
        ...query,
        sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
      };
      if (lower) {
        const window = { timestamp: 'created_time', created_time: { on_or_after: lower } };
        body.filter = query.filter ? { and: [query.filter, window] } : window;
      }
      for await (const row of notionPages(
        (cursor) => read(body, cursor),
        () => {
          capped = true;
        },
      )) {
        lastCreated = editTime(row.created_time);
        yield row;
      }
      if (!capped) return;
      if (!lastCreated || lastCreated === lower) {
        throw new Error(
          'Incomplete Notion inventory: the per-query cap shares one created_time; narrow the data source',
        );
      }
      lower = lastCreated;
    }
  }

  private async pageMetadata(
    id: string,
    sourceHint?: string,
  ): Promise<{ page: Json; owner: string }> {
    let page: Json;
    try {
      page = await this.request(`pages/${id}`);
    } catch (error) {
      if (error instanceof HttpError && [403, 404].includes(error.status)) {
        if (error.status === 403) await this.validateSchema(sourceHint ?? this.dataSourceId);
        throw new PageUnavailableError('Notion page inaccessible: HTTP ' + error.status, {
          cause: error,
        });
      }
      throw error;
    }
    if (idOf(page.id) !== id) throw new Error('Notion returned an unexpected page ID');
    const parent = object(page.parent);
    const owner = parent.type === 'data_source_id' ? idOf(parent.data_source_id) : null;
    if (!owner || !this.sources.has(owner))
      throw new PageUnavailableError('Page is outside the configured data sources');
    editTime(page.last_edited_time);
    return { page, owner };
  }

  /** A cached block can move or be replaced while an old download URL expires. */
  async refreshHostedAsset(
    asset: Pick<MediaAsset, 'block_id' | 'page_id' | 'modality' | 'original_url'>,
  ): Promise<{ original_url: string; url_expires_at: string }> {
    const blockId = normalizeId(asset.block_id);
    const pageId = normalizeId(asset.page_id);
    let id = blockId;
    let file: Json | undefined;
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(id)) throw new Error('Cyclic Notion block parent chain');
      visited.add(id);
      const block = await this.getBlock(id);
      if (block.object !== 'block' || idOf(block.id) !== id || inTrash(block))
        throw new Error('Notion media or enclosing block is no longer active');
      if (id === blockId) {
        if (block.type !== asset.modality) throw new Error('Notion media block has changed type');
        const payload = object(block[asset.modality]);
        if (payload.type !== 'file') throw new Error('Notion media is no longer a hosted file');
        file = object(payload.file);
      } else if (
        block.type === 'child_page' ||
        block.type === 'child_database' ||
        (block.type === 'synced_block' && object(block.synced_block).synced_from != null)
      ) {
        throw new Error('Notion media is outside the indexed page content');
      }
      const parent = object(block.parent);
      if (parent.type === 'page_id' && idOf(parent.page_id) === pageId) break;
      if (parent.type !== 'block_id')
        throw new Error('Notion media no longer belongs to the indexed page');
      id = idOf(parent.block_id);
    }
    const { page, owner } = await this.pageMetadata(pageId);
    if (inTrash(page)) throw new Error('Notion media page is no longer active');
    if (this.rootId) await this.validateSchema(owner);
    const url = file?.url;
    const expires = file?.expiry_time;
    if (typeof url !== 'string' || !URL.canParse(url)) throw new Error('Invalid Notion hosted URL');
    const address = new URL(url);
    if (address.protocol !== 'https:' || address.username || address.password)
      throw new Error('Invalid Notion hosted URL');
    if (
      assetLocationIdentity('notion_hosted', url) !==
      assetLocationIdentity('notion_hosted', asset.original_url)
    )
      throw new Error('Notion media was replaced; sync the page before mirroring');
    if (typeof expires !== 'string' || !(Date.parse(expires) > this.now()))
      throw new Error('Notion did not return a current file expiry');
    return { original_url: url, url_expires_at: expires };
  }

  private async completeRelations(pageId: string, properties: Json): Promise<Json> {
    const full = { ...properties };
    for (const [name, raw] of Object.entries(properties)) {
      const prop = object(raw);
      if (prop.type !== 'relation' || prop.has_more !== true) continue;
      if (typeof prop.id !== 'string' || !prop.id)
        throw new Error('Missing Notion relation property ID');
      // Notion returns its short property IDs URL-encoded, including slash and percent.
      const propertyId = encodeURIComponent(decodeURIComponent(prop.id));
      if (propertyId === '.' || propertyId === '..') throw new Error('Invalid Notion property ID');
      const relation = [];
      for await (const item of notionPages((cursor) => {
        const qs = new URLSearchParams({ page_size: '100' });
        if (cursor) qs.set('start_cursor', cursor);
        return this.request(`pages/${pageId}/properties/${propertyId}?${qs}`);
      })) {
        if (item.type !== 'relation') throw new Error('Unexpected Notion relation property item');
        relation.push({ id: idOf(object(item.relation).id) });
      }
      full[name] = { ...prop, relation, has_more: false };
    }
    return full;
  }

  private async resolveActor(reference: unknown): Promise<ActorKind | undefined> {
    const id = actorId(reference);
    if (!id) return;
    const known = actorKind(reference) ?? this.actorTypes.get(id);
    if (known) return known;
    let user: Json;
    try {
      user = await this.request('users/' + id);
    } catch (error) {
      // User-info capability is optional. A denied user lookup does not make the page inaccessible.
      if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return;
      throw error;
    }
    if (actorId(user) !== id) return;
    const kind = actorKind(user);
    if (kind) {
      if (this.actorTypes.size >= 512) this.actorTypes.delete(this.actorTypes.keys().next().value!);
      this.actorTypes.set(id, kind);
    }
    return kind;
  }

  async getPage(
    pageId: string,
    options: { previous?: PageSnapshot; sourceId?: string } = {},
  ): Promise<PageSnapshot> {
    const id = normalizeId(pageId);
    const { page, owner } = await this.pageMetadata(
      id,
      options.sourceId ?? options.previous?.source.data_source_id,
    );
    // A registered database can be moved after startup. A cached column schema
    // alone cannot authorize reading content beneath an optional root page.
    if (this.rootId) await this.validateSchema(owner);
    const schema = await this.currentSchema(owner);
    const rawProperties = object(page.properties);
    const archived = inTrash(page);
    const observedProperties = archived
      ? rawProperties
      : await this.completeRelations(id, rawProperties);
    page.properties = observedProperties;
    const listingHash = propertiesHash(observedProperties);
    const previous =
      options.previous?.source.page_id === id &&
      options.previous.source.data_source_id === owner &&
      options.previous.source.status === 'active'
        ? options.previous
        : undefined;
    const { blocks, media } = archived
      ? { blocks: [], media: [] }
      : await readPageTree(id, listingHash, (parent) => this.listChildren(parent), previous);
    const creatorId = actorId(page.created_by);
    const editorId = actorId(page.last_edited_by);
    const sameActor = creatorId !== undefined && creatorId === editorId;
    let creator: ActorKind | undefined;
    let editor: ActorKind | undefined;
    if (!archived) {
      if (sameActor) {
        creator = actorKind(page.created_by) ?? (await this.resolveActor(page.last_edited_by));
        editor = actorKind(page.last_edited_by) ?? creator;
        if (creator !== editor)
          throw new Error('Notion returned conflicting types for the same actor');
      } else {
        creator = await this.resolveActor(page.created_by);
        editor = await this.resolveActor(page.last_edited_by);
      }
    }
    if (editor === 'person') {
      // The block tree spans multiple HTTP requests. Authenticate its edition after the last read.
      const confirmed = await this.pageMetadata(id, owner);
      if (
        owner !== confirmed.owner ||
        inTrash(confirmed.page) ||
        page.last_edited_time !== confirmed.page.last_edited_time ||
        actorId(confirmed.page.last_edited_by) !== editorId ||
        actorKind(confirmed.page.last_edited_by) === 'bot' ||
        actorId(confirmed.page.created_by) !== creatorId ||
        propertiesHash(object(confirmed.page.properties)) !== propertiesHash(rawProperties)
      )
        throw new Error(
          'Notion page edition changed while verifying its human editor; retry this read',
        );
    }
    return {
      ...mapPage(page, owner, schema, blocks, media, new Date(this.now()).toISOString()),
      authorship: {
        ...(creator ? { creator } : {}),
        ...(editor ? { editor, verifiedEdition: editor === 'person' } : {}),
      },
      listing_properties_hash: listingHash,
    };
  }

  private async properties(
    fields: NativeCreateFields,
    sourceId = this.dataSourceId,
    previous?: Json,
  ): Promise<Json> {
    if (!hasPageProperties(fields)) return {};
    try {
      return toNotionProperties(fields, await this.currentSchema(sourceId), previous);
    } catch (error) {
      throw new DefinitiveWriteError(
        error instanceof Error ? error.message : 'Invalid page properties',
        { cause: error },
      );
    }
  }

  listChildren(blockId: string): AsyncIterable<Json> {
    const parent = normalizeId(blockId);
    return notionPages((cursor) => {
      const query = new URLSearchParams({ page_size: '100' });
      if (cursor) query.set('start_cursor', cursor);
      return this.request(`blocks/${parent}/children?${query}`);
    });
  }

  getBlock(blockId: string): Promise<Json> {
    return this.request(`blocks/${normalizeId(blockId)}`);
  }

  private content(fields: PageFields): AstBlock[] {
    try {
      if (fields.markdown !== undefined && fields.blocks !== undefined)
        throw new Error('Provide either markdown or blocks');
      return fields.markdown !== undefined
        ? parseMarkdown(fields.markdown)
        : (fields.blocks ?? []).map(contentBlockToAst);
    } catch (error) {
      throw new DefinitiveWriteError(
        error instanceof Error ? error.message : 'Invalid page content',
        { cause: error },
      );
    }
  }

  private appendPrepared(
    parentId: string,
    trees: InsertTree[],
    position: InsertPosition,
    beforeSend?: () => void,
  ) {
    return appendPrepared(parentId, trees, position, (parent, body) =>
      this.request(`blocks/${parent}/children`, 'PATCH', body, true, beforeSend),
    );
  }

  async patchBlock(id: string, payload: Json, beforeSend?: () => void): Promise<void> {
    await this.request(`blocks/${normalizeId(id)}`, 'PATCH', payload, true, beforeSend);
  }

  async archiveBlock(id: string, beforeSend?: () => void): Promise<void> {
    await this.request(`blocks/${normalizeId(id)}`, 'DELETE', undefined, true, beforeSend);
  }

  appendBlocks(
    parentId: string,
    nodes: AstBlock[],
    position: InsertPosition = 'end',
    beforeSend?: () => void,
  ): Promise<string[]> {
    return this.appendPrepared(parentId, prepareInsertion(nodes), position, beforeSend);
  }

  async appendMedia(
    parentId: string,
    media: { modality: Modality; url: string; caption?: string; filename?: string },
    afterBlockId?: string,
    beforeSend?: () => void,
  ): Promise<string> {
    if (!URL.canParse(media.url)) throw new DefinitiveWriteError('Invalid external media URL');
    const url = new URL(media.url);
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new DefinitiveWriteError('Notion media requires an HTTPS URL without credentials');
    const node = contentBlockToAst({
      type: media.modality,
      url: media.url,
      ...(media.caption === undefined ? {} : { caption: media.caption }),
    });
    if (node.type === 'file' && media.filename) node.name = media.filename;
    const ids = await this.appendBlocks(
      parentId,
      [node],
      afterBlockId ? { after: afterBlockId } : 'end',
      beforeSend,
    );
    return ids[0]!;
  }

  async appendSection(
    parentId: string,
    markdown: string,
    position: InsertPosition = 'end',
    beforeSend?: () => void,
  ): Promise<ReconcileStats> {
    const nodes = this.content({ markdown });
    if (!nodes.length)
      throw new DefinitiveWriteError('The section append needs at least one block');
    const trees = prepareInsertion(nodes, true);
    await this.appendPrepared(parentId, trees, position, beforeSend);
    return insertionStats(trees);
  }

  async createPage(
    fields: NativeCreateFields,
    beforeSend?: () => void,
    onPageCreated?: (id: string) => void,
  ): Promise<{ id: string }> {
    const trees = prepareInsertion(this.content(fields), true);
    const properties = await this.properties(fields);
    const parent = { type: 'data_source_id', data_source_id: this.dataSourceId };
    // Simple documents fit the create call. Deep or larger ones use fresh IDs from append responses.
    const single = { parent, properties, children: trees.map((tree) => tree.block) };
    const inline =
      trees.every((tree) => !tree.descendants.length) &&
      trees.reduce((sum, tree) => sum + tree.count, 0) <= 100 &&
      Buffer.byteLength(JSON.stringify(single)) <= 500_000;
    const result = await this.request(
      'pages',
      'POST',
      inline ? single : { parent, properties, children: [] },
      true,
      beforeSend,
    );
    try {
      const id = idOf(result.id);
      onPageCreated?.(id);
      if (!inline) await this.appendPrepared(id, trees, 'end', beforeSend);
      return { id };
    } catch (error) {
      throw new UncertainWriteError(
        'Notion accepted the page; verify its content before retrying',
        { cause: error },
      );
    }
  }

  async updatePage(
    pageId: string,
    fields: PageFields,
    current?: PageSnapshot,
    beforeSend?: () => void,
  ): Promise<{ id: string; telemetry: ReconcileStats; noChanges?: true }> {
    const id = normalizeId(pageId);
    if (
      current &&
      (normalizeId(current.source.page_id) !== id ||
        !this.sources.has(normalizeId(current.source.data_source_id)))
    )
      throw new DefinitiveWriteError(
        'Snapshot does not belong to the requested page and data source',
      );
    const desired = this.content(fields);
    if (fields.markdown !== undefined && !current) current = await this.getPage(id);
    const plan =
      fields.markdown === undefined
        ? undefined
        : planReconciliation(id, astFromBlocks(current!.blocks), desired);
    const additions = plan ? [] : prepareInsertion(desired, true);
    const properties = await this.properties(
      fields,
      current?.source.data_source_id,
      current?.source.raw_properties,
    );
    // Native metadata writes can be skipped when the caller supplied the fresh guarded snapshot.
    if (current) {
      for (const [name, patch] of Object.entries(properties)) {
        const native = patch as Json;
        const previous = current.source.raw_properties[name] as Json | undefined;
        if (!previous) continue;
        if (
          ('title' in native && fields.title === current.source.title) ||
          ('rich_text' in native && fields.scope === current.source.scope) ||
          ('multi_select' in native &&
            JSON.stringify(fields.tags) === JSON.stringify(current.source.tags)) ||
          ('select' in native &&
            (native.select as Json | null)?.name === (previous.select as Json | null)?.name)
        )
          delete properties[name];
      }
    }
    let changedProperties = false;
    try {
      if (Object.keys(properties).length) {
        await this.request(`pages/${id}`, 'PATCH', { properties }, true, beforeSend);
        changedProperties = true;
      }
      if (additions.length) await this.appendPrepared(id, additions, 'end', beforeSend);
      const telemetry = plan
        ? await applyReconciliation(plan, {
            patchBlock: (block, patch) => this.patchBlock(block, patch, beforeSend),
            archiveBlock: (block) => this.archiveBlock(block, beforeSend),
            appendBlocks: (parent, nodes, position) =>
              this.appendBlocks(parent, nodes, position, beforeSend),
          })
        : insertionStats(additions);
      const changedBlocks =
        telemetry.blocksUpdated + telemetry.blocksInserted + telemetry.blocksDeleted;
      if (!changedProperties && changedBlocks === 0) return { id, telemetry, noChanges: true };
      return { id, telemetry };
    } catch (error) {
      if (changedProperties)
        throw new UncertainWriteError('Page properties changed; verify remaining block mutations', {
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
