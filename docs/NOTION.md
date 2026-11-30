# Connect a Notion data source

## Start fresh under a root page

From a source checkout, install dependencies with `npm ci`. Give the integration access to the intended root and its children. Set `NOTION_TOKEN` and `NOTION_ROOT_ID` in a private `.env` in the working directory or in the process environment. The bootstrap discovers data source IDs. Use a private V2 `KB_CACHE_PATH` on the host that should serve the index.

| Command                                             | Effect                                                                                                                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run notion:bootstrap`                          | Read-only preview. Counts readable notes, skipped records, incomplete collections and existing V2 databases.                                                                                 |
| `npm run notion:bootstrap -- --apply --keep-legacy` | Provision or reuse the V2 databases, verify the imported notes and warm this host's cache. The original collections stay online.                                                             |
| `npm run notion:bootstrap -- --apply --write-env`   | Perform the same import, update the two data source assignments in the local `.env`, and move verified legacy collections to Notion Trash. Omit `--write-env` to only print the assignments. |

The primary database is **Memories**. **Media & Sources** and **Entities & Triggers** link to it through native Notion relations. Memories exposes Name, Tier, Status, Importance, Scope, Tags and Source. Kind supports writes from the existing V2 server. An imported note has native readable blocks, the `legacy-import` tag, an episodic or semantic tier, and a Source URL pointing to the original. The source page ID distinguishes two originals with the same title. Run one bootstrap at a time against a given root.

The bootstrap verifies copies before archiving. An unreadable collection, uncertain write, conflicting destination or changed source inventory leaves the originals available for a retry. Malformed Base64, empty pages and recognized test stubs are reported and skipped. Verified reading-view duplicates are skipped. A readable edition with different content or an unverified footer is copied in full with the `legacy-reading` tag. A reading projection whose contents cannot be copied and verified stays in place for review. Ordinary source pages, unrelated databases and the root's own text blocks stay in place. Existing clients that still use a legacy data source need a separate cutover before its archive. Where those clients are active, start with `--keep-legacy`.

The initial sync builds local SQLite and FTS5. A configured embedding provider is also called and may charge for indexing. Without a configured model, the command reports lexical coverage and skips embedding. It prints `NOTION_DATA_SOURCE_ID` and `KB_EXTRA_DATA_SOURCE_IDS` for use by the V2 runtime. Restart long-lived clients after changing their configuration. [Notion database creation](https://developers.notion.com/reference/create-a-database) · [Data source queries](https://developers.notion.com/reference/query-a-data-source)

## Configure access

1. Create an internal Notion connection with read-content access and connect it to the intended database. Enable insert-content and update-content capabilities if the agent will create, update, or archive pages.
2. Copy the data source ID for the table you want to index. A database can contain several data sources. The database response lists their IDs under `data_sources`. [Notion's data source guide](https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03)
3. Set the environment in your MCP client or load a private file using Node's `--env-file` flag. Call `kb_sync` and then `kb_status` to verify that the connection can read the schema and index the table.

| Environment variable    | Value                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `NOTION_TOKEN`          | Token for the connection with access to the table.                                                                                  |
| `NOTION_DATA_SOURCE_ID` | UUID of the primary data source used for creates.                                                                                   |
| `NOTION_ROOT_ID`        | Optional UUID of the direct parent page of the database. The server checks this binding.                                            |
| `KB_CACHE_PATH`         | Local SQLite file. Defaults to `~/.notion-agent-memory/v2/knowledge.sqlite`. A registry shares this cache and its operation ledger. |
| `KB_ENABLE_WRITES`      | `false` by default. Set to `true` and restart the MCP server to enable page mutations and media ingestion.                          |

Use `KB_EXTRA_DATA_SOURCE_IDS` for additional sources. Bare UUIDs have role `general`. Named entries accept `sources`, `notes`, `entities`, or `general`, for example `notes=11111111-1111-4111-8111-111111111111,entities=22222222-2222-4222-8222-222222222222`. The primary has role `sources`. Grant the integration access to each intended database. Each registered database must satisfy `NOTION_ROOT_ID` when it is configured. Use matching registry settings for processes sharing a cache. Removing a source takes its cached content out of the active scope.

The cache holds page text, file URLs, and mutation receipts. Give the server a private directory on a local disk where SQLite can create the database and its WAL side files. Use a single writer service for a given workflow. Separate host caches have separate operation ledgers.

### Optional properties for agent memory

Add these columns if people should inspect or edit cognitive metadata in Notion. Column names are matched case-insensitively. Dedicated property names take precedence over the aliases. The cache stores fields without a compatible property and upgrades existing pages automatically. Existing media pages default to episodic memories, other ordinary pages to semantic facts, and inferred notes to hypotheses. New HTTP quick captures default to episodes.

| Notion property                            | Type             | Stored value                                                               |
| ------------------------------------------ | ---------------- | -------------------------------------------------------------------------- |
| `Tier` or `Type`                           | Select           | `core`, `episodic`, `semantic`, or `procedural`                            |
| `Epistemic Status` or `Status`             | Select or Status | `fact`, `preference`, `hypothesis`, `episode`, `superseded`, or `archived` |
| `Importance` and `Confidence`              | Number           | Each ranges from 0 to 1                                                    |
| `Occurred At`, `Valid From`, `Valid Until` | Date             | Event time and validity interval. Date-only values are interpreted in UTC. |
| `Superseded By`                            | Relation         | A single replacement page                                                  |

For a native Status column, create the desired status choices including `superseded` in Notion first. A `Type` or `Status` workflow unrelated to memory can keep its existing choices. Replacements also leave human-readable lineage in the page body. Access counts, last recall time and operation receipts live in SQLite. To share those local fields across clients, connect them to the same daemon. [Recall, supersession and reflection](MEMORY.md)

### Recommended three-database layout

Create the three databases under the same root page and connect the integration to all three. Use **Sources** as the hub. The following relation column names are examples you can create in Notion.

| Database     | Registry role      | Contents and relations                                                                                                                                         |
| ------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sources**  | Primary, `sources` | One page per paper, recording, document or capture. Add a **Mentions** relation to **Entities** to link the people, tools or concepts discussed in the source. |
| **Notes**    | Extra, `notes`     | One page per finding or decision. Add an **Evidence** relation to **Sources** and select the pages that substantiate the note.                                 |
| **Entities** | Extra, `entities`  | One canonical page per person, organization or concept. Show the reverse of **Mentions** in Notion if you want linked sources visible on each entity page.     |

Set `NOTION_DATA_SOURCE_ID` to the Sources data source UUID and register the other two with `KB_EXTRA_DATA_SOURCE_IDS=notes=<notes-uuid>,entities=<entities-uuid>`. These roles label the registry. New pages created through `kb_create_page` or HTTP capture go to the primary source. The sync engine reads actual Notion relation properties and inline page mentions to build the graph. After syncing, try `kb_get_neighbors` on a linked source page to see its notes and entities.

## Table properties

The only required property is Notion's built-in title. Its display name can be anything. The integration discovers it by its property type and detects the optional fields by name without regard to capitalization.

| Property                           | Notion type         | Behavior                                                                                                     |
| ---------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Any title column, such as **Name** | Title               | Required. Holds the page title.                                                                              |
| **Kind**                           | Select              | Optional. Recognized values are `note`, `fact`, `inference`, `resource`, and `media`. The default is `note`. |
| **Scope**                          | Rich text or Select | Optional. Groups pages by project or workspace. The default is an empty scope.                               |
| **Tags**                           | Multi-select        | Optional. Supplies tag labels for search and filtering. The default is an empty list.                        |

If a reserved optional name has the wrong type, adjust its type or rename it before syncing. To set any optional field through a write tool, add its matching column first. Other Notion columns can stay on the table. Operation IDs, request hashes, and sync cursors are local SQLite fields.

## Page content and media

A page body is composed of native Notion blocks. Reading walks nested children in order and keeps block IDs, types, parent IDs, and metadata. Captions, lists, code, quotes, and headings contribute readable page content. Search results for a block use a Notion page link with a block anchor. Child pages, child databases, and synced block copies keep their references. The index follows content owned by the source page.

External assets retain their original URL. Notion-hosted file URLs expire. Text sync queues eligible media, and the worker can refresh a hosted URL from the original block before streaming the file into the vault. Once mirrored, use `kb_get_asset` for a local file URI or a fresh signed S3 URL. The Notion block link identifies the citation. See the [media storage guide](ASSETS.md) and [Notion file objects](https://developers.notion.com/reference/file-object).

## Sync and write behavior

The first scan, a forced full scan or a changed schema reads the source in full. Incremental scans start at the individual source's watermark minus 60 seconds. Checkpoints retain all page IDs observed at the high timestamp. Throughout the overlap the engine checks timestamps and property fingerprints. Matching pages require zero block requests. On a changed page the client can reuse unchanged containers; a targeted sync, content webhook, or full sync reads all owned blocks. Polling cannot detect a content-only edit that leaves both the visible timestamp and property fingerprint unchanged.

| `kb_sync` input                  | Effect                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `{}` or `{"mode":"incremental"}` | Update registered sources. Add `data_source_id` to restrict a scan.                                                                |
| `{"mode":"tombstone_sweep"}`     | Compare active IDs with a completed Notion inventory. Archive missing pages locally, remove search hits and retain audit metadata. |
| `{"mode":"full"}`                | Re-read content and reconcile missing pages. The earlier `force_full:true` spelling is also supported.                             |
| `{"page_id":"<uuid>"}`           | Force a fresh read of one page and resolve its current source or inaccessible status.                                              |

A failed or incomplete inventory cannot archive unseen pages or publish its checkpoint. For the documented 10,000-result cap, the client partitions the scan by creation time and stops if a capped time window cannot make progress. [Notion large-source queries](https://developers.notion.com/guides/data-apis/query-large-data-sources)

`kb_get_neighbors` traverses one or two hops across active sources. A database relation yields a labeled property edge. A page mention yields a block edge with an excerpt and a deep link. Following an edge backwards supplies a backlink. A page ID can be referenced before its title is indexed. SQLite schema version 3 adds the registry, graph and job queue. Opening an existing V2 cache migrates it and backfills relationships from stored native properties and blocks.

Search uses the local index. A page read can fetch a missing page by ID within the configured data source.

For an update, use the page's `last_edited_time` or `content_hash` from `kb_get_page` as its precondition. Pass `markdown` to reconcile the edited body, `blocks` to append a flat list, or just the properties to change. A create also accepts either body format. The client uses Notion API version `2026-03-11`. It batches siblings in groups of at most 100 and uses the IDs returned by Notion to populate deeper children. [Notion append and position semantics](https://developers.notion.com/reference/patch-block-children)

`kb_append_blocks` accepts a Markdown fragment. Omit the target to append to the page, specify an editable container to append children, or supply an ordinary heading ID to insert at the end of its section. Search hits carry the page version, so the client can submit the fragment directly from a hit. The server still reads the live page to verify the version and target, then refreshes its local snapshot after a successful edit.

### Editing rich content

`kb_get_page.body_markdown` is the editable body. A page mention uses `@[Title](notion://page/<uuid>)`. Inline math uses dollar signs, a block equation has its own `$$` fences, and list indentation expresses nesting. Tables use pipe syntax. Toggles use `<details><summary>…</summary>…</details>`. Alerts use `> [!NOTE]` or `> [!WARNING]`. Preserve the emitted attributes when editing a colored block or a table with custom header settings.

| Content            | Example in the editable body                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date mention       | `@[Review](notion://date/2026-11-29)`                                                                                                                                                                         |
| Underline or color | `<u>Due today</u>`, `<span data-color="red">Urgent</span>`                                                                                                                                                    |
| Code caption       | Put `:caption Measurement script` immediately after the closing code fence.                                                                                                                                   |
| External media     | `!audio[Recorded interview](https://example.org/interview.ogg)`. Other directives include `!video`, `!pdf`, `!file`, `!bookmark`, and `!embed`. Use `![Caption](https://example.org/image.png)` for an image. |

Hosted media uses a stable `notion://asset/<block_id>` reference in the body. Its current download URL and expiration are in `media_assets`. Editing a caption can update the existing native block. Read-only block markers identify unsupported native blocks. Removing a protected reference, including by deleting its parent, rejects the replacement before any remote writes. An empty Markdown body can clear a page containing only editable blocks.

### Write receipts and failures

The reconciliation counts refer to blocks. An unchanged body produces zero block mutations; a guarded update still reads the current page. A successful write returns its `operation_id`, `page_id`, `action`, and `cache_refreshed`. Block records, media, heading paths and full-text hits are updated in one SQLite page transaction. Notion and SQLite commit separately. If `cache_refreshed` is false, run `kb_sync` to repair the local index. Keep the original UUID and request when replaying a write. A partially applied remote operation stays pending and requires checking the page before taking further action.

## Background sync and webhooks

Plain stdio mode starts without a timer or a listener. Set `KB_BACKGROUND_SYNC_INTERVAL_SECONDS` to a positive number of whole seconds for periodic incremental scans. A worker also schedules an ID inventory at the greater of one hour and ten polling intervals. To run independently of an MCP client's lifetime, start the build with its private environment file.

```sh
node --env-file=/absolute/private/path/worker.env dist/index.js --sync-worker
```

A standalone worker requires polling or a webhook port. A webhook-only worker wakes on a notification and checks periodically for jobs submitted through other cache connections. Use one listener per port. For a separate stdio client sharing the cache, keep the same Notion, registry and vault settings and omit the worker port and polling interval.

1. For the standalone worker, set `KB_WEBHOOK_PORT` and route a public HTTPS endpoint to `http://127.0.0.1:<port>/webhooks/notion`. For the unified HTTP daemon below, route the same path to `KB_HTTP_PORT`. It uses a single listener.
2. During registration, set `KB_WEBHOOK_VERIFICATION_FILE` to a **new file in an existing private directory**, leave `NOTION_WEBHOOK_SECRET` unset and start the receiver. Create the subscription in Notion. The handshake writes its token once. Windows uses the directory's inherited ACL.
3. Confirm the token in the Notion subscription UI. Configure that verified value as `NOTION_WEBHOOK_SECRET`, remove the capture-file setting, then restart. The receiver checks an HMAC-SHA256 of the original request bytes using a constant-time comparison. [Notion webhook verification](https://developers.notion.com/reference/webhooks)
4. Subscribe to page creation, content and property updates, deletion, restoration, moves and permission updates. Events may be delayed, aggregated or reordered. Each accepted event commits its deduplication receipt and jobs together; the worker reads current Notion state. [Notion event delivery](https://developers.notion.com/reference/webhooks-events-delivery)

Use `kb_status` for queue counts and each source's last inventory. Jobs carry renewable leases. Failures retry with exponential backoff and enter `dead_letter` after five attempts. The local `sync_jobs` table records the last error. After correcting its cause, run a targeted or source sync to repair the index. Background work updates the local cache even when remote write tools are disabled.

## Unified HTTP daemon for shared clients

A single Node 24 process can serve multiple MCP clients, receive captures and handle signed Notion events using one cache and operation ledger. Add these settings to the private environment file that holds the Notion connection. Generate a dedicated random bearer token, for example with `openssl rand -hex 32`, and store it in the server and authorized clients. Keep the Notion integration token and webhook signing secret separate.

```dotenv
KB_TRANSPORT=http
KB_HTTP_HOST=127.0.0.1
KB_HTTP_PORT=8787
KB_HTTP_AUTH_TOKEN=<dedicated-random-token>
KB_HTTP_PUBLIC_ORIGIN=https://kb.example.org
KB_ENABLE_WRITES=true
```

Set `KB_ENABLE_WRITES=true` when clients should be able to change Notion. For loopback-only access, omit `KB_HTTP_PUBLIC_ORIGIN`. Start from the built project directory.

```sh
node --env-file=/absolute/private/path/http.env dist/index.js
```

| Route                   | Access and behavior                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`                  | Configure a Streamable HTTP client with the endpoint URL and `Authorization: Bearer <token>`. Clients share the service's active data sources and configured write authority.                                                                   |
| `POST /api/v1/capture`  | Send the same bearer credential and `Content-Type: application/json`. The server requires write access and a JSON body up to 1 MiB.                                                                                                             |
| `POST /webhooks/notion` | Configure the verification file during registration and then the signing secret as described above. The route checks `X-Notion-Signature` against the original request bytes once registered. Notion sends this request without a bearer token. |
| `GET /healthz`          | Returns `{"status":"ok"}` for a live daemon. Use authenticated `kb_status` to inspect source sync, queue state and embedding coverage.                                                                                                          |

POST to `/api/v1/memory/bootstrap`, `/api/v1/memory/recall`, and `/api/v1/memory/remember` with the same bearer credential and JSON content type. Only remember changes Notion. Recall can increment local access counters. [Memory API and example request](MEMORY.md#use-the-http-api)

For external clients, terminate TLS on a reverse proxy and bind the daemon to loopback. Set `KB_HTTP_PUBLIC_ORIGIN` to the exact external HTTPS origin including its nondefault port, if any. Forward the original `Host`, `Origin`, `Authorization` and `X-Notion-Signature` headers and preserve the webhook body bytes. The daemon validates the actual `Host` and any supplied `Origin`. In an Nginx TLS server block the upstream location can use the following settings.

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_buffering off;
}
```

The HTTP daemon starts its queue worker automatically. Set `KB_BACKGROUND_SYNC_INTERVAL_SECONDS` if it should also poll Notion. A local stdio MCP client can use `kb_sync` and `kb_index_embeddings` on demand. The standalone `--sync-worker` in stdio mode processes background jobs and can expose the dedicated webhook port. Use the unified daemon when clients need `/mcp` or REST over HTTP.

### Capture a page and replay its receipt

With `KB_HTTP_AUTH_TOKEN` set in the client's environment, run the following in a POSIX shell. Generate the JSON file once for this capture, keeping its UUID for retries.

```sh
node -e 'const {randomUUID}=require("node:crypto"); console.log(JSON.stringify({operation_id:randomUUID(),title:"Field interview",markdown:"## Finding\nThe new intake process takes two minutes.",url:"https://example.org/interview"}))' > capture.json
curl --fail-with-body -sS https://kb.example.org/api/v1/capture \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @capture.json
```

Provide at least one of `title`, `markdown`, `url` or `media_url`. The daemon can derive a title from the first Markdown line or a URL hostname. `url` adds a bookmark. `media_url` adds a native media block and must point to a durable HTTPS URL. You can specify its `modality` and `caption`. To set `scope` or `tags`, add the corresponding optional table properties. The successful create returns the page ID and operation receipt. For additions to an existing page, use the `kb_append_blocks` MCP tool with the page's current precondition. Eligible media mirror in the background, analysis runs when its provider is configured, and an active embedding provider indexes new or changed text. Follow progress with `kb_status`.

If a response is lost, resend the **same file to the same service**. A completed write replays its stored receipt. Reusing a UUID with a different effective request returns `409`. An uncertain remote write requires checking the Notion page and original operation ledger before further action. A missing or invalid bearer credential returns `401`. With a valid credential and disabled writes, capture returns `403`.
