# Changelog

## 2.0.0 (unreleased)

- Add `npm run notion:bootstrap` to preview a root, provision linked V2 databases, import readable legacy notes and warm a local search index.

- Add progressive recall, on-demand visual expansion, context and time reminders, and multi-hop associative retrieval. Schema 8 records provenance, enforces trust boundaries for core memories and reminders, and recognizes independently attributable human edits.

- Add core, episodic, semantic and procedural memory with temporal recall, local access reinforcement, versioned belief lineage and evidence-linked consolidation. Schema 7 upgrades V2 caches in place. Five memory tools and three authenticated REST routes share the existing knowledge service.

- Search text and media with multilingual BM25, optional embeddings, graph-aware reciprocal rank fusion and optional reranking. Schema 6 indexes only changed passages and retains their citations. Review possible duplicates or contradictions before creating a page.
- Serve Streamable HTTP MCP, authenticated quick capture, signed Notion events and health on one port. Stdio clients can keep their existing configuration.

- Index image OCR, PDF pages and time-aligned audio/video transcripts. Reuse AI results by content hash and optionally publish a companion note beside the original media. Schema 5 retains existing text search, media and write receipts.

- Mirror media to a local or S3-compatible content-addressed vault, recover expired Notion file URLs and ingest native media with searchable captions. Schema 4 preserves previous media processing results.

- Support multi-source incremental sync, deletion inventories, signed Notion webhooks and durable background jobs. Follow relation or mention edges with `kb_get_neighbors`.

- Edit rich Markdown in place, preserve referenced media and read-only blocks, and append to a selected section with `kb_append_blocks`. Block search results include their heading path.

- Introduce the V2 knowledge base with native Notion blocks, a local SQLite block and media index, and a new `kb_*` MCP tool interface.
- Start with a separate V2 cache. The 0.x runtime, its journal format, and its private service adapters belong to the previous architecture.

## 0.3.3

- Enforce terminal operation state before a write reaches the authority. Incomplete terminal receipts fail closed.
- Add regressions for rejected, completed, and uncertain operations.

## 0.3.2

- Accept schema-valid authority input up to the default 512 KiB limit. Explicit lower limits still apply.

## 0.3.1

- Stage authority operations atomically before remote mutation.
- Preserve original request bodies and byte-level digests for recovery and verification.
