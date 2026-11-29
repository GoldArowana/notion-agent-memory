# Notion Agent Memory

A local MCP server that turns one or more Notion data sources into a searchable knowledge base. Keep writing in ordinary Notion pages. An agent can search a Chinese or English phrase, open the exact matching block, and read the surrounding page with its media captions.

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

On Windows, paths such as `C:/work/notion-agent-memory/dist/index.js` work in the same JSON. The server can also inherit the settings documented in [Notion setup](docs/NOTION.md).

## Search a notebook

1. Call `kb_status` to see registered sources, their watermarks, job counts, pending media, and graph size.
2. Call `kb_sync` with `{}` to build the initial index. Later calls overlap each watermark by 60 seconds and skip unchanged page trees. Use `{"mode":"tombstone_sweep"}` for an ID inventory or `{"page_id":"<uuid>"}` to force a fresh read of one page.
3. Call `kb_search` with `{"query":"实验结果 latency"}`. Optionally supply `scope`, `kind`, `tags`, or `modality`. Each block result includes its section headings in `heading_path` and links directly to that block.
4. Pass a result's `page_id` to `kb_get_page` for its metadata, Markdown, block outline, and media assets.

Use `kb_get_neighbors` with a page ID and depth 1 or 2 to follow Notion relations and mentions across your sources. An inline mention includes the citing block, its excerpt and its link. To add another source, enable periodic polling, or receive signed updates, see the [sync and webhook guide](docs/NOTION.md#background-sync-and-webhooks).

Search ranks word matches with SQLite FTS5 and BM25. `Intl.Segmenter` splits multilingual input into words. Multiple terms can match independently, and adjacent terms get a phrase boost. Image, audio, video, PDF and file blocks carry captions and hosting metadata.

To keep media after a Notion download URL expires, call `kb_mirror_assets` after syncing or enable a background worker. `kb_get_asset` returns the stored file's identity and a usable access URL. The default vault is local. S3, R2 and MinIO can store the same content-addressed objects. See the [media storage and ingest guide](docs/ASSETS.md).

## Search inside media

To search inside media, configure a compatible vision or transcription endpoint and run `kb_analyze_assets`. Search results can point to a PDF page or a time range inside a recording. Use `kb_get_timeline_or_transcript` to read the surrounding material. Notion companion notes are opt-in. See [media analysis and retrieval](docs/PERCEPTION.md).

## Write a page

Set `KB_ENABLE_WRITES=true` and restart the server to expose `kb_create_page`, `kb_update_page`, `kb_append_blocks`, `kb_ingest_media`, and `kb_archive_page`. Supply the corresponding Notion connection capabilities. To create a page, generate a UUID for this logical operation and pass it to `kb_create_page`.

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

To edit existing content, read `kb_get_page`, change the relevant text in its `body_markdown`, and send the edited body to `kb_update_page` as `markdown`. The display field `markdown` also includes the page title. A changed paragraph is patched under its original block ID, so links and comments attached to that block keep their target. Keep the media references and read-only markers from the original body. Receipts report `blocksUnchanged`, `blocksUpdated`, `blocksInserted`, and `blocksDeleted`.

For a small addition, call `kb_append_blocks` with just the new fragment. The search hit contains the target block ID, block type, and indexed page version, so the client can append without requesting the page body. Use that version and a fresh operation UUID. This example adds a task at the end of a heading section.

```json
{
  "page_id": "2f1aaee1-40c9-4939-8748-159dfec559aa",
  "target_block_id": "d5d7c8dd-8f74-42da-b2a1-69b26136cbf9",
  "operation_id": "e8a278e1-4748-4668-98c9-642828d858bf",
  "expected_last_edited_time": "2026-11-29T08:00:00.000Z",
  "markdown": "- [ ] Repeat the latency measurement"
}
```

Omit `target_block_id` to append at the page root. For updates, appends and archives, pass `expected_last_edited_time` or `expected_content_hash` from the page you read. Retry with the same UUID, inputs and SQLite ledger. Check the Notion page if a write is pending after a network interruption. Other editors can change a page between a version check and a remote write.

## Source layout

```text
src/
  config.ts                  Environment and cache settings
  domain/types.ts            Page, block, asset, and operation contracts
  assets/                    Streaming ingest, local and S3 vaults, mirroring
  ai/                        Visual and speech providers, temporal windows and companion notes
  storage/                   Versioned SQLite schema, FTS5, word segmentation
  notion/                    Rich block AST, Markdown codec, reconciliation and Notion API
  service/knowledge-service.ts   Sync, retrieval, and idempotent mutations
  sync/                      Incremental sync, webhooks, and background jobs
  mcp/server.ts              Tool registration and input validation
  index.ts                   Stdio entry point
test/                        Storage, API, service, and MCP protocol tests
```

Run `npm run check` for strict type checking, formatting verification, and the automated tests. Start V2 with a dedicated cache file. Its database schema and tool names are new in version 2.
