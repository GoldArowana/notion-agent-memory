import { normalizeId, NOTION_ID_PATTERN } from '../domain/types.js';
import { createNotionRequest, notionPages } from './api-client.js';

/** Native Notion objects include dynamic block payloads and workspace-defined property names. */
export type NotionObject = Record<string, any>;
export type BootstrapRequest = (
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: Record<string, unknown>,
) => Promise<NotionObject>;

/** The administrative CLI has its own transport. Scoped runtime clients retain
 * their existing methods and authorization checks. */
export function bootstrapApi(
  token: string,
  options: { fetch?: typeof fetch } = {},
): BootstrapRequest {
  if (!token.trim()) throw new Error('Missing Notion token');
  const request = createNotionRequest({ token, ...options });
  return (method, path, body) => {
    const endpoint = path.split('?', 1)[0];
    const query =
      method === 'POST' &&
      (endpoint === 'search' ||
        /^(?:data_sources|databases)\/[\da-f-]+\/query$/i.test(endpoint ?? ''));
    return request(path, method, body, method !== 'GET' && !query);
  };
}

/** Return rows only after the entire inventory has been validated. */
export async function listNotion(
  request: BootstrapRequest,
  path: string,
  body?: Record<string, unknown>,
): Promise<NotionObject[]> {
  const rows: NotionObject[] = [];
  const separator = path.indexOf('?');
  const endpoint = separator < 0 ? path : path.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? '' : path.slice(separator + 1));
  if (params.has('start_cursor') || (body && Object.hasOwn(body, 'start_cursor')))
    throw new Error('A complete Notion inventory must begin at its first page');
  for await (const row of notionPages(async (cursor) => {
    let page: NotionObject;
    if (body === undefined) {
      params.set('page_size', '100');
      if (cursor) params.set('start_cursor', cursor);
      page = await request('GET', endpoint + '?' + params.toString());
    } else {
      page = await request('POST', path, {
        ...body,
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
    }
    if (page.object !== 'list' || (page.has_more === false && page.next_cursor != null))
      throw new Error('Incomplete or invalid Notion list');
    return page;
  }))
    rows.push(row);
  return rows;
}

/** Materialize one page's owned tree. Child pages/databases and synced
 * copies are references; asking for their children would enter another object. */
export async function readNoteBlocks(
  request: BootstrapRequest,
  pageId: string,
): Promise<NotionObject[]> {
  const root = normalizeId(pageId);
  const seen = new Set([root]);
  async function children(parent: string): Promise<NotionObject[]> {
    const blocks = await listNotion(request, 'blocks/' + parent + '/children');
    const result: NotionObject[] = [];
    for (const block of blocks) {
      const id = normalizeId(block.id);
      if (seen.has(id)) throw new Error('Repeated block in Notion page tree');
      seen.add(id);
      const owner = block.parent,
        type = block.type,
        payload = block[type];
      if (
        block.object !== 'block' ||
        typeof type !== 'string' ||
        !Object.hasOwn(block, type) ||
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        typeof block.has_children !== 'boolean' ||
        block.in_trash ||
        block.archived ||
        block.is_archived ||
        !owner ||
        !['page_id', 'block_id'].includes(owner.type) ||
        normalizeId(owner[owner.type]) !== parent
      )
        throw new Error('Cannot verify active Notion block and its owning parent');
      if (block.children != null || payload.children != null)
        throw new Error('Unexpected inline children in Notion block listing');
      if (
        type === 'synced_block' &&
        payload.synced_from !== null &&
        (payload.synced_from?.type !== 'block_id' ||
          !NOTION_ID_PATTERN.test(payload.synced_from.block_id))
      )
        throw new Error('Cannot verify synced block reference');
      const boundary =
        type === 'child_page' ||
        type === 'child_database' ||
        (type === 'synced_block' && payload.synced_from !== null);
      if (block.has_children && !boundary) {
        const nested = await children(id);
        if (!nested.length) throw new Error('Notion returned an incomplete block tree');
        result.push({ ...block, children: nested });
      } else result.push(block);
    }
    return result;
  }
  return children(root);
}
