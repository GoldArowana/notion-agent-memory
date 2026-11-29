# Media storage and ingest

## Keep a local copy

1. Call `kb_sync` to index the page and queue its eligible media.
2. Call `kb_mirror_assets` with `{"page_id":"<page UUID>"}` to mirror that page, or with `{}` to process due jobs across active sources. A [background worker](NOTION.md#background-sync-and-webhooks) also drains the queue.
3. Pass an `asset_id` or a `block_id` from the index to `kb_get_asset`. A mirrored asset has a SHA-256, a byte size, a MIME type and a persistent URI. `kb_status.vault` and `kb_sync.vault` report blob count, total stored bytes and pending mirrors.

The local vault defaults to an `assets` directory beside the SQLite file. Set `KB_ASSET_DIR` to change it before the first mirror. Use a private directory. Back up both the SQLite cache and its object directory. A cache records the identity of its vault so a process pointed at another directory, endpoint or bucket cannot silently return unrelated objects.

The mirror streams into private temporary storage, checks file signatures and counts bytes while hashing. The default per-file limit is 500 MiB (524288000 bytes); set `KB_MAX_ASSET_BYTES` to a positive integer to change it. A source with a missing or near-expiry Notion URL is refreshed from its block. HTTP 401 or 403 during download also triggers a refresh. Local and remote vaults use the same sharded key format, `cas/ab/cd/<sha256>.<ext>`. Several blocks can reference one physical object.

External media is eligible by default. Set `KB_MIRROR_EXTERNAL_MEDIA=false` to keep its reference only. Downloads require HTTPS and public destinations. The downloader checks all resolved addresses, pins the connection to approved addresses and repeats the checks on redirects. A failed mirror retains the origin reference. A targeted `kb_mirror_assets` call can retry the asset after the cause has been corrected.

## Use S3, Cloudflare R2 or MinIO

Provide `KB_S3_ENDPOINT`, `KB_S3_BUCKET`, `KB_S3_ACCESS_KEY_ID` and `KB_S3_SECRET_ACCESS_KEY` in the private environment of every process using the cache. The endpoint uses path-style bucket addressing. `KB_S3_REGION` defaults to `auto` for R2; set the bucket region for AWS. Use HTTPS for the endpoint. A local MinIO on loopback can use HTTP.

The vault signs HEAD, GET (including byte ranges) and PUT with AWS Signature Version 4. The credentials must permit reading and writing the CAS prefix and distinguishing a missing object in HEAD. `kb_get_asset` creates a fresh temporary download URL for an S3 object. A Notion embed requires a stable public URL. If this bucket has a public HTTPS origin or CDN, set `KB_S3_PUBLIC_BASE_URL` to the base that serves its object keys. Objects embedded through this base are accessible to people who have their URLs. [AWS request signing](https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html)

## Analyze mirrored media

Mirrored image, PDF, audio and video blocks are eligible for [media analysis](PERCEPTION.md). With no provider configured, the server keeps the bytes accessible and the analysis jobs pending.

## Attach an asset to a page

Enable writes and call `kb_ingest_media` with a target page, a modality, and exactly one of `local_path` or `url`. Local files must be under an explicit directory in `KB_INGEST_ROOTS`. Separate multiple absolute directories with `;` on Windows and `:` on macOS or Linux. The paths are interpreted on the machine running the MCP server.

```json
{
  "page_id": "2f1aaee1-40c9-4939-8748-159dfec559aa",
  "operation_id": "c6cc65dc-4cd4-4a22-992c-1ed2fb062062",
  "modality": "image",
  "local_path": "/data/imports/spectrogram.png",
  "caption": "Spectrogram of recording 12"
}
```

Pass `after_block_id` to place the new block immediately after an existing sibling. With a CDN or a suitable public HTTPS source, ingestion appends a native media block and indexes its caption. Check `attached` and `cache_refreshed` in the result. A local upload without an embedding URL returns `attached: false` and a durable asset ID retrievable through `kb_get_asset`. For retriable workflows, supply one operation UUID and reuse it with the same arguments. An uncertain Notion append must be verified before attempting another attachment.
