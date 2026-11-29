# Connect a Notion data source

## Configure access

1. Create an internal Notion connection with read-content access and connect it to the intended database. Enable insert-content and update-content capabilities if the agent will create, update, or archive pages.
2. Copy the data source ID for the table you want to index. A database can contain several data sources. The database response lists their IDs under `data_sources`. [Notion's data source guide](https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03)
3. Set the environment in your MCP client or load a private file using Node's `--env-file` flag. Call `kb_sync` and then `kb_status` to verify that the connection can read the schema and index the table.

| Environment variable    | Value                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `NOTION_TOKEN`          | Token for the connection with access to the table.                                                                      |
| `NOTION_DATA_SOURCE_ID` | UUID of the target data source.                                                                                         |
| `NOTION_ROOT_ID`        | Optional UUID of the direct parent page of the database. The server checks this binding.                                |
| `KB_CACHE_PATH`         | Local SQLite file. Defaults to `~/.notion-agent-memory/v2/knowledge.sqlite`. A separate data source needs its own file. |
| `KB_ENABLE_WRITES`      | `false` by default. Set to `true` to expose the four mutation tools and restart the MCP server.                         |

The cache holds page text, file URLs, and mutation receipts. Give the server a private directory on a local disk where SQLite can create the database and its WAL side files. Use a single writer service for a given workflow. Separate host caches have separate operation ledgers.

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

External assets keep their original URL. For a Notion-hosted file, consult its `url_expires_at` before using the temporary URL. When a cached URL on an active page has expired, `kb_get_page` refreshes that page and returns current file metadata. A failed refresh surfaces an error. Use the Notion page or block link for a durable reference. An asset row tracks its processing state and can later hold an OCR result or transcript. [Notion file objects](https://developers.notion.com/reference/file-object)

## Sync and write behavior

Call `kb_sync` to pick up edits. A `force_full` sync also reconciles pages missing from a completed source scan, such as pages moved out of the database. An interrupted or incomplete query keeps the previous watermark. Pages already fetched can be searched. The service only marks missing pages as archived after a complete full scan. Notion caps an individual data source query at 10,000 results. A query reported as incomplete raises an error and requires a narrower source or query partitioning. [Notion query limits](https://developers.notion.com/reference/query-a-data-source#pagination-limit)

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
