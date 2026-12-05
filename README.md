# Notion Agent Memory

Give Codex and Claude Code a shared record of project decisions that you can read and edit in Notion. When a decision changes, a new session can find the current answer using the old terminology, cite the paragraph behind it, or look up what was true on an earlier date.

[中文快速上手](docs/QUICKSTART.zh-CN.md) · [Connect your Notion workspace](#run-the-server) · [Glama directory listing](https://glama.ai/mcp/servers/GoldArowana/notion-agent-memory)

## Try it without a Notion account

With Node.js 24.22.1 or later, clone the repo and run the demo. After installing dependencies, the demo runs locally with sample data and no API keys.

```sh
git clone https://github.com/GoldArowana/notion-agent-memory.git
cd notion-agent-memory
npm ci
npm run demo
```

One MCP session records that the catalog uses MySQL, updates the decision to PostgreSQL, and exits. A second, read-only session searches for **MySQL** twice. Each answer includes the source paragraph and its sample block ID.

| Search | As of      | Source paragraph returned                                        |
| ------ | ---------- | ---------------------------------------------------------------- |
| MySQL  | Today      | The catalog uses PostgreSQL for transactional inventory updates. |
| MySQL  | 2023-01-01 | The catalog uses MySQL.                                          |

The demo uses the real memory tools with a simulated Notion API and a temporary SQLite index. Both the sample pages and the index are discarded when it exits. [Demo source](scripts/demo.mjs)

## Run the server

Install Node.js 24.22.1 or later. Run these commands in the checkout.

```sh
npm ci
npm run build
```

To start from a root page, set `NOTION_TOKEN` and `NOTION_ROOT_ID` and run `npm run notion:bootstrap` for a read-only preview. The bootstrap can provision three linked databases and import readable legacy notes. [Fresh-start commands](docs/NOTION.md#start-fresh-under-a-root-page)

To use an existing database, create a Notion connection with access to it. Copy `.env.example` to a private `.env` file, enter the token and the **data source ID**, then start the stdio server.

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
3. Call `kb_search` with `{"query":"实验结果 latency"}`. Narrow the results with `scope`, `kind`, `tags`, `modality`, `data_source_id`, or an inclusive `date_range`. Each block result includes its section headings in `heading_path` and links directly to that block.
4. Pass a result's `page_id` to `kb_get_page` for its metadata, Markdown, block outline, and media assets.

Use `kb_get_neighbors` with a page ID and depth 1 or 2 to follow Notion relations and mentions across your sources. An inline mention includes the citing block, its excerpt and its link. To add another source, enable periodic polling, or receive signed updates, see the [sync and webhook guide](docs/NOTION.md#background-sync-and-webhooks).

Search works immediately after sync using SQLite FTS5, multilingual word segmentation, and BM25. For semantic recall, configure an embedding endpoint, call `kb_index_embeddings`, then check `kb_status.embeddings` for indexed and eligible chunk counts. Hybrid search combines exact terms with semantic neighbors, boosts linked pages, and can rerank the leading 30 passages. Each result exposes its ranking signals and any degraded provider stages. [Retrieval and tool reference](docs/ARCHITECTURE.md) · [Cloud and local GPU settings](docs/PERCEPTION.md)

To keep media after a Notion download URL expires, call `kb_mirror_assets` after syncing or enable a background worker. `kb_get_asset` returns the stored file's identity and a usable access URL. The default vault is local. S3, R2 and MinIO can store the same content-addressed objects. See the [media storage and ingest guide](docs/ASSETS.md).

## Give an agent memory

After `kb_sync`, call `memory_bootstrap` with `{"scope":"project-a","max_tokens":1000}` to prepare a brief for a new session. Call `memory_recall` with `{"query":"database decision","scope":"project-a"}` for cited overviews. Use `detail_level: "auto_budget"` with `max_tokens` to fit a model context, or pass selected page or chunk IDs to `memory_expand` for full text and optional images. Related pages can surface through the Notion graph even when their wording differs from the query.

Use `memory_remember` to save an observation and `memory_supersede` when a belief changes. To inspect lessons drawn from past episodes, call `memory_consolidate` in preview mode. Use `memory_arm_trigger` for a future reminder, then supply `context_query` during bootstrap or recall to check for due or relevant alerts. [Memory inputs, provenance and examples](docs/MEMORY.md)

## Search inside media

To search inside media, configure a compatible vision or transcription endpoint and run `kb_analyze_assets`. Search results can point to a PDF page or a time range inside a recording. Use `kb_get_timeline_or_transcript` to read the surrounding material. Notion companion notes are opt-in. See [media analysis and retrieval](docs/PERCEPTION.md).

## Write a page

To check a draft against existing work, call `kb_find_similar_or_conflicts` with `text` or `page_id`. Pass `dedup_check: true` to `kb_create_page` to pause creation when it finds candidates. Review the cited passages. The response includes `created: false` when the check stops the create.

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

## Share a daemon or capture from a phone

Start with the private environment file used above. Set `KB_TRANSPORT=http` and a dedicated `KB_HTTP_AUTH_TOKEN`, then run the same Node entry point. Connect a Streamable HTTP client to `http://127.0.0.1:8787/mcp` with bearer authentication. Enable writes to submit Markdown, a source link, or media to `POST /api/v1/capture` with a stable operation UUID. With a signed Notion subscription the same listener also accepts change notifications. [Notion topology, HTTP deployment and capture example](docs/NOTION.md) · [Endpoint and storage reference](docs/ARCHITECTURE.md)

## Source layout

```text
src/
  config.ts                  Environment and cache settings
  domain/types.ts            Page, block, asset, and operation contracts
  assets/                    Streaming ingest, local and S3 vaults, mirroring
  ai/                        Visual, speech, embedding and reranking clients
  search/                    Incremental vector index, hybrid retrieval and memory ranking
  storage/                   Versioned SQLite schema, FTS5, word segmentation
  notion/                    Rich block AST, Markdown codec, reconciliation and Notion API
  service/knowledge-service.ts   Sync, retrieval, and idempotent mutations
  sync/                      Incremental sync, webhooks, and background jobs
  mcp/server.ts              Tool registration and input validation
  transports/                HTTP MCP, capture, memory endpoints and admission checks
  index.ts                   Stdio, HTTP daemon, and standalone worker entry point
test/                        Storage, API, service, and MCP protocol tests
```

Run `npm run check` for strict type checking, formatting verification, and the automated tests. Start V2 with a dedicated cache file. Its database schema and tool names are new in version 2.
