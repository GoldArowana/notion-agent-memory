# Notion Agent Memory

A local MCP server that turns a Notion data source into a searchable knowledge base. Keep writing in ordinary Notion pages. An agent can search a Chinese or English phrase, open the exact matching block, and read the surrounding page with its media captions.

## Run the server

Install Node.js 24.22.1 or later. Run these commands in the checkout.

```sh
npm ci
npm run build
```

Create a Notion connection with access to your database. Copy `.env.example` to a private `.env` file, enter the token and the **data source ID**, then start the stdio server.

```sh
node --env-file=.env dist/index.js
```

A stdio server waits for an MCP client. To connect a client, give it the Node executable and absolute paths to the environment file and compiled entry point. Most clients accept a configuration like this one.

```json
{
  "mcpServers": {
    "notion-kb": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/private.env",
        "/absolute/path/to/notion-agent-memory/dist/index.js"
      ]
    }
  }
}
```

On Windows, paths such as `C:/work/notion-agent-memory/dist/index.js` work in the same JSON. The server can also inherit the five variables documented in [Notion setup](docs/NOTION.md).

## Search a notebook

1. Call `kb_status` to see the configured data source, cache counts, pending media count, and sync watermark.
2. Call `kb_sync` with `{}` to build the initial index. Later calls request pages edited **at or after** the watermark. Use `{"force_full":true}` to rescan the source and reconcile pages that disappeared.
3. Call `kb_search` with `{"query":"实验结果 latency"}`. Optionally supply `scope`, `kind`, `tags`, or `modality`. Results link directly to a Notion page or to a matching block within it.
4. Pass a result's `page_id` to `kb_get_page` for its metadata, Markdown, block outline, and media assets.

Search ranks word matches with SQLite FTS5 and BM25. `Intl.Segmenter` splits multilingual input into words. Multiple terms can match independently, and adjacent terms get a phrase boost. Image, audio, video, PDF, and file blocks carry captions and hosting metadata. The registry includes slots for persistent object URIs, checksums, OCR, and transcripts for a future processing stage.

## Write a page

Set `KB_ENABLE_WRITES=true` and restart the server to expose `kb_create_page`, `kb_update_page`, and `kb_archive_page`. Supply the corresponding Notion connection capabilities. To create a page, generate a UUID for this logical operation and pass it to `kb_create_page`.

```json
{
  "operation_id": "27260d58-3e58-4e43-a103-f425ccf37d76",
  "title": "Latency experiment",
  "blocks": [
    { "type": "heading_2", "text": "Results" },
    { "type": "paragraph", "text": "Median latency fell to 35 ms." },
    { "type": "image", "url": "https://example.org/latency.png", "caption": "Latency by run" }
  ]
}
```

An update can change properties and append blocks. Updates and archives require a page ID and the `expected_last_edited_time` or `expected_content_hash` from the version you read. Retry a logical operation with its original UUID and request. The local SQLite ledger can return a completed result after restart. An interrupted write may stay pending if Notion's outcome is unknown. Inspect the Notion page before taking further action. Notion editors and independent caches can change the page between the precondition check and the write.

## Source layout

```text
src/
  config.ts                  Environment and cache settings
  domain/types.ts            Page, block, asset, and operation contracts
  storage/                   Versioned SQLite schema, FTS5, word segmentation
  notion/                    Notion API, rate limiting, native block mapping
  service/knowledge-service.ts   Sync, retrieval, and idempotent mutations
  mcp/server.ts              Tool registration and input validation
  index.ts                   Stdio entry point
test/                        Storage, API, service, and MCP protocol tests
```

Run `npm run check` for strict type checking, formatting verification, and the automated tests. Start V2 with a dedicated cache file. Its database schema and tool names are new in version 2.
