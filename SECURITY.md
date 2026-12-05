# Security Policy

## Local-First Trust & Privacy Model

Notion Agent Memory caches Notion pages, media references, and write receipts in a local SQLite database on your workstation (or your self-hosted HTTP daemon). Treat both the `.env` file and the SQLite cache directory as private user data:

- **Private credentials & cache permissions:** `init` writes `.env` with mode `0600` on POSIX systems, and `SqliteStore` initializes the local cache directory with mode `0700` and database file with `0600`.
- **Write gating:** Notion write mutations require `KB_ENABLE_WRITES=true`. Read-only sessions cannot create, modify, or archive Notion pages.
- **SSRF & media safety:** Remote media mirroring validates HTTPS and public IP resolution per hop and pins connections to validated addresses; local media ingestion is restricted to explicitly configured `KB_INGEST_ROOTS`.
- **Prompt-injection defense:** External captures and clipped web pages carry `external_untrusted` provenance, cannot enter `core` memory or arm prospective triggers, and are wrapped in `<untrusted_external_memory source="...">` with diagnostic warnings during recall and session context compilation.
- **HTTP daemon authentication:** Streamable HTTP MCP (`/mcp`), quick capture (`/api/v1/capture`), and memory endpoints require a dedicated bearer token (`KB_HTTP_AUTH_TOKEN`), and `/webhooks/notion` validates raw-body HMAC-SHA256 signatures with constant-time comparison.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via **GitHub Security Advisories** (`Security → Advisories → Report a vulnerability` on this repository). Include:

1. A clear description of the issue and affected files or endpoints.
2. Minimal reproduction steps or a proof-of-concept test case.
3. Any suggested mitigation.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
