# V2 multimodal knowledge base

Notion holds the editable pages. One registry binds the server to a primary data source and any additional sources the owner enables. SQLite holds the local index, write receipts, and background queue. The asset vault holds media bytes. Each search result carries enough information to reopen the cited source.

```mermaid
flowchart TD
    subgraph clients["1 · Clients and events"]
        A["MCP clients via stdio or authenticated HTTP"]
        B["Quick capture via HTTP"]
        C["Notion changes via signed webhook"]
    end
    subgraph knowledge["2 · Knowledge service and Notion"]
        D["Registry, incremental sync, guarded writes"]
        E["Native Notion blocks ↔ rich AST ↔ editable Markdown"]
        D <--> E
    end
    subgraph storage["3 · Storage and media processing"]
        F["SQLite WAL · pages, graph, receipts and leased jobs"]
        G["Local or S3-compatible vault · SHA-256 objects"]
        H["Optional vision and speech analysis → located passages"]
        F --> G --> H
    end
    subgraph retrieval["4 · Retrieval and governance"]
        I["FTS5 BM25 and incremental vector index"]
        J["Rank fusion, one-hop graph, optional freshness and reranking"]
        K["Citations, memory activation, validity windows and session briefs"]
        I --> J --> K
    end
    A --> D
    B --> D
    C --> D
    D <--> F
    H --> I
    F --> I
```

## From capture to citation

1. A capture creates a primary-source page in one logical write. A UUID and input hash identify its receipt. A successful replay reads the receipt. If the remote outcome is uncertain, the pending record tells the caller to verify the original page before taking further action.
2. Sync projects native blocks, relation and mention edges, media bindings, and text passages in SQLite. The worker can mirror media into the vault, share analysis across identical verified blobs, and attach OCR, PDF pages or timestamped transcript segments to their original page and asset. The initial sync and any required mirror or analysis can also be invoked from stdio.
3. A page-level job selects missing or changed chunk hashes for the active embedding profile. Requests contain at most 64 inputs. Long passages are split on Unicode boundaries and pooled back to a single vector so one chunk keeps its original citation. Changing the endpoint, model or configured dimensions changes the index profile. A credential rotation at the same endpoint preserves it. Point writers and search clients sharing a cache at the same profile.
4. Search tokenizes the query with `Intl.Segmenter` and ranks lexical candidates with FTS5 BM25, field weights and phrase matching. Dense recall uses an exact dot product of L2-normalized vectors. Hybrid mode fuses both ranks with weighted reciprocal rank fusion (`k = 60`), accounts for exact identifiers, then applies one-hop graph proximity and inbound links. Set `recency_boost: true` for an edit-time boost with a 180-day half-life.
5. A configured reranker receives up to 30 candidates with title, heading and modality. Use `rerank: false` to skip that call. Results contain the Notion link, block ID, heading path, neighboring snippets, and applicable asset, PDF page or time range. Repeated text at the same logical location can share a result with additional citations. Distinct PDF pages and time windows retain their locators.

`mode: "lexical"` uses keyword recall. The default hybrid request falls back to lexical recall when the active index is empty or the query encoder fails. Explicit `semantic` requires a configured encoder and returns an empty list for an empty eligible index. Query filters apply to candidate selection and result assembly. The optional reranker and query encoder can incur provider fees; for a local-only text search choose lexical mode with reranking disabled. A paid provider may charge for a network retry after an interrupted call.

Use `kb_index_embeddings` to backfill a cache, including after upgrading from schema 5. `kb_status.embeddings` reports `totalChunks`, `embeddedChunks`, `embeddingModel`, and `hybridSearchReady`. Ready means at least one current vector is searchable. Compare both counts for full coverage. Exact scan latency depends on dimension, hardware, corpus size and cache warmth; it excludes query encoding, reranking and network time.

For a reproducible scan benchmark, run `npm run build` followed by `npm run bench:vector -- 128 384`. It generates 50,000 distinct vectors per dimension, runs the actual top-10 lookup, and reports cold latency and warm p50/p95 across 31 queries. The dense path uses a portable WebAssembly SIMD kernel built from the checked-in text source. Sparse filters and hosts without SIMD can use the exact JavaScript implementation. The matrix budget is 256 MiB. Larger vector spaces are scanned from SQLite.

## MCP tool catalog

| Tool                            | Purpose                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `kb_status`                     | Inspect the source registry, active jobs, media capabilities and vector coverage.         |
| `kb_sync`                       | Scan registered sources, sweep missing pages, or refresh an individual page.              |
| `kb_search`                     | Retrieve ranked passages with citations, filters and ranking evidence.                    |
| `kb_get_page`                   | Read page metadata, editable body, block outline and original media.                      |
| `kb_get_neighbors`              | Traverse relations, mentions and backlinks to a depth of one or two.                      |
| `kb_get_asset`                  | Resolve a stored asset and its access URL or local URI.                                   |
| `kb_mirror_assets`              | Copy eligible media to the configured vault.                                              |
| `kb_analyze_assets`             | Generate or reuse media extractions, optionally writing a companion note when authorized. |
| `kb_get_timeline_or_transcript` | Read extraction details for an asset, time interval or PDF page.                          |
| `kb_index_embeddings`           | Drain eligible embedding jobs for a page, source or registry and report cache reuse.      |
| `kb_find_similar_or_conflicts`  | Compare a draft or indexed page against other active pages and quote candidate evidence.  |
| `kb_create_page`                | Create a page, optionally screening for overlap before the write.                         |
| `kb_update_page`                | Edit properties or reconcile a Markdown body against its current version.                 |
| `kb_append_blocks`              | Append a fragment to a page, block or heading section.                                    |
| `kb_ingest_media`               | Import an allowed local file or remote URL, optionally attaching native media.            |
| `kb_archive_page`               | Move a version-checked page to the Notion trash.                                          |
| `memory_bootstrap`              | Assemble a token-budgeted session brief with core memories first.                         |
| `memory_recall`                 | Rank current or historical memories and optionally reinforce returned pages.              |
| `memory_remember`               | Create, merge or supersede an observation with a replayable operation UUID.               |
| `memory_supersede`              | Replace an outdated belief and preserve its validity interval and evidence.               |
| `memory_consolidate`            | Preview or commit semantic or procedural memories derived from episodes.                  |
| `memory_expand`                 | Inspect full passages and optional native image or video-frame content from the vault.    |
| `memory_arm_trigger`            | Save a visible Notion reminder with a local semantic or time condition and firing limit.  |

The default catalog exposes 15 tools. Enabling writes adds `kb_create_page`, `kb_update_page`, `kb_append_blocks`, `kb_ingest_media`, `kb_archive_page`, `memory_remember`, `memory_supersede` and `memory_arm_trigger`, for 23 tools total. A consolidation preview is available in both modes. Committing it requires writes. Indexing, access reinforcement, delivery counters for previously armed reminders, and media extraction can run with remote writes disabled. [Memory workflow](MEMORY.md)

## HTTP surface

| Route                           | Caller and authentication                                       | Result                                                                                                |
| ------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `/mcp`                          | Streamable HTTP MCP client with a bearer token                  | MCP initialization, discovery, and tool calls through the SDK.                                        |
| `POST /api/v1/capture`          | Clipper, mobile shortcut or script with a bearer token and JSON | Write receipt for the supplied operation UUID. Requires writes enabled.                               |
| `POST /api/v1/memory/bootstrap` | Agent with bearer token and JSON                                | Budgeted session context.                                                                             |
| `POST /api/v1/memory/recall`    | Agent with bearer token and JSON                                | Ranked memory evidence, optionally as of an earlier instant.                                          |
| `POST /api/v1/memory/remember`  | Agent with bearer token and JSON                                | Remember receipt. Requires writes enabled.                                                            |
| `POST /webhooks/notion`         | Verified Notion subscription with `X-Notion-Signature`          | Deduplicates and enqueues events. Initial subscription verification uses the private token-file flow. |
| `GET /healthz`                  | HTTP probe                                                      | Minimal process health. Use the authenticated `kb_status` tool for index details.                     |

Run `KB_TRANSPORT=http` for a shared server, or leave the default `stdio` for a client-managed process. One bearer token grants its holder access to the tools exposed by that daemon across its active registry. Keep it in the calling client's secret store. The Notion guide covers deployment and subscription verification. [Deployment and capture](NOTION.md) · [Streamable HTTP protocol](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)

## SQLite schema 8

| Tables                                                                                                 | What they preserve                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data_sources`, `sources`, `blocks`                                                                    | Registered data sources, page snapshots, native blocks and version guards.                                                                                 |
| `knowledge_edges`                                                                                      | Typed references with direction and citing locations.                                                                                                      |
| `sync_state`, `sync_jobs`, `sync_webhook_events`, `write_operations`                                   | Checkpoints, active vector profile, job leases and retries, delivered event IDs and write receipts.                                                        |
| `media_assets`, `asset_blobs`, `asset_publish_leases`, `local_asset_ingests`                           | Page-to-media bindings, content-addressed objects and publication/ingest state.                                                                            |
| `blob_ai_extractions`, `blob_ai_leases`, `blob_ai_dispatches`, `companion_leases`, `companion_appends` | Reusable media extraction revisions, provider coordination and companion-write reconciliation.                                                             |
| `content_chunks`, `search_chunks`, `chunks_fts`                                                        | Searchable passages with exact source locations, tokenized projections, and the FTS5 virtual table.                                                        |
| `chunk_embeddings`                                                                                     | Little-endian normalized Float32 vectors, keyed by chunk ID and checked against content hash and active profile.                                           |
| `memory_operations`                                                                                    | Reconciliation decisions and resumable memory writes.                                                                                                      |
| `memory_reflections`, `memory_reflection_evidence`, `memory_reflection_scans`                          | Reflection receipts, cited episode evidence, and checkpoints for scheduled scans.                                                                          |
| `prospective_arming`, `prospective_control_pages`, `prospective_memories`, `prospective_fts`           | In-flight arming receipts, visible Notion control and anchor IDs, scope, condition text and vector profile, delivery limits and a lexical candidate index. |

Schema 7 adds tier, epistemic status, importance, confidence, event time, validity start and end, successor ID, access count and last recall time to `sources`. `knowledge_edges` can represent `supersedes`, `contradicts`, `derived_from_episode` and `reinforces` alongside native relations and mentions. A `supersedes` edge points from the replacement to its predecessor. A `derived_from_episode` edge points from a distilled memory to its source episode. A recall increments local counters on the matching pages.

Schema 8 persists deterministic L0 abstracts and L1 overviews on both `sources` and `content_chunks`. L2 reads the stored native blocks or original passage. A changed passage refreshes its own projections and its page overview. Source trust and locally observed content editions are stored independently of page text. The upgrade uses provenance evidence from existing receipts and gives unresolved authorship a conservative default until a later sync can establish it.

Memory recall seeds personalized PageRank with ranked hits. It reads a bounded three-hop neighborhood from the current SQLite snapshot and propagates probability across weighted native and memory edges for twelve iterations at damping 0.85. Scope, time and source eligibility apply during traversal. The graph includes at most 256 nodes and 2,048 arcs per query. From a source checkout, run `npm run bench:ppr` to measure indexed graph construction and propagation on the included synthetic corpus.

SQLite manages the FTS shadow tables. Caches upgraded with duplicate legacy media bindings may also contain `media_v3_extra_bindings` for migration audit. A foreign key cascades chunk deletion to its vector, and a content hash change invalidates the prior vector. Start V2 with a dedicated database. Back up an existing V2 cache with the SQLite backup API or after shutting down its clients and worker before an upgrade.

For a three-database workspace, use Sources for captured material, Notes for authored knowledge and Entities for reusable concepts. Connect them with native relations and index them through one registry. The deployment guide covers property types and IDs, and the provider guide includes cloud and RTX 4090 settings. [Notion setup](NOTION.md) · [Provider presets](PERCEPTION.md) · [Asset vaults](ASSETS.md)
