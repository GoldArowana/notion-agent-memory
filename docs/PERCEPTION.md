# Search inside images, documents and recordings

## Enable a provider

AI analysis is optional. With neither API key set, `kb_status.ai_provider.status` is `unconfigured`. Sync, mirroring, ordinary search and reading previously cached transcripts still work. A configured background worker will send eligible mirrored media to the endpoints selected below. For manual processing, run the stdio server without a background interval or webhook listener and call `kb_analyze_assets` yourself.

| Setting                                             | Purpose                                                                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KB_AI_BASE_URL`, `KB_AI_API_KEY`, `KB_VLM_MODEL`   | OpenAI-compatible vision chat completions. Defaults to the OpenAI v1 base and model name `gpt-4o-mini`.                                                                      |
| `KB_ASR_BASE_URL`, `KB_ASR_API_KEY`, `KB_ASR_MODEL` | OpenAI-compatible audio transcriptions with `verbose_json` segment timestamps. Defaults to the vision base and model name `whisper-1`. A separate base requires its own key. |
| `KB_AUTO_ENRICH_NOTION`                             | Set to `true` together with `KB_ENABLE_WRITES=true` for automatic companion notes. The default is `false`.                                                                   |

Set the model IDs to ones the endpoint serves. A local server can use loopback HTTP and an explicit local key value. Remote endpoints require HTTPS. Provide the keys through the server's private environment. Check `kb_status.ai_provider.vision` and `.asr` to see which capabilities are configured. A provider must support the requested input and response types. [File transcription](https://developers.openai.com/api/docs/guides/speech-to-text) and [PDF inputs](https://developers.openai.com/api/docs/guides/pdf-files).

## Analyze and retrieve

1. Sync and mirror a page. Call `kb_analyze_assets` with `{"page_id":"<page UUID>"}`, or supply an `asset_id`. An empty object drains due analysis jobs. The result reports analyzed assets, cache hits, chunks created, companion updates and failures.
2. Use `kb_search` with an ordinary phrase from the diagram, PDF or conversation. A media hit includes the citing Notion block and heading path. PDF hits carry a one-based `page_number`. Audio and video hits carry `start_ms`, `end_ms` and a readable `time_range`.
3. Call `kb_get_timeline_or_transcript` with one asset or block ID. Supply a page number for a PDF or a millisecond range for a recording. For example, `{"asset_id":"<asset ID>","start_ms":120000,"end_ms":180000}` returns material overlapping the third minute. Results include the summary, original segments and grouped chapters. Timestamps refer to the source media; the block link opens the citation in Notion.

Images retain OCR text, a structural description and suggested tags. Poppler's optional `pdftotext` can read embedded text page by page. Scanned pages can use `pdftoppm` and vision; a PDF-capable endpoint can handle the original document when local preparation is unavailable. An inline image or whole-PDF request has a 16 MiB binary limit. Audio uses a file-backed multipart upload. For video, optional FFmpeg prepares 16 kHz mono speech and samples up to 24 timestamped thumbnails. Without FFmpeg, a configured transcription endpoint can receive its supported container directly. An endpoint's upload limits and supported codecs still apply.

With FFmpeg installed, audio inputs larger than 24 MiB can be encoded as 16 kHz mono MP3 and uploaded in approximately 20-minute parts. The transcript uses the encoder's actual start time for each part, preserving absolute timestamps and speaker labels. Local encoding is bounded to twelve hours of media and a five-minute native-tool budget. Without FFmpeg the original file is submitted directly and the endpoint's upload limit applies.

The timeline keeps the provider's segment boundaries and speaker labels when available. Retrieval windows favor sentence breaks, roughly 30–120 seconds and up to about 600 estimated tokens. Long silences stay separate. Very short recordings and indivisible long segments keep their observed times. Visual notes use observed frame times, including during silence.

## Cache, retries and companion notes

SQLite schema 5 stores one extraction per verified vault SHA-256 and separate `content_chunks` for its references. Each chunk carries its own text hash and token estimate. Search exposes that hash as `chunk_content_hash`; `content_hash` remains the page version used for guarded edits. Archiving a page removes its active hits. Reading a local-only asset uses its page-scoped handle and cached extraction. A Notion companion requires a native media block.

Repeated analyses reuse the extraction, including across processes sharing the same cache. A video may require several provider requests for its audio and sampled frames. `force_reanalyze: true` authorizes another inference. If a provider may have accepted a request but its result could not be recorded, telemetry flags `requiresForceReanalyze`. Inspect the failure before authorizing another charge. Independent machines with separate SQLite caches account for their own requests.

To publish one companion, enable writes and pass `writeback_to_notion: true`. The service inserts a toggle beside the original media, with a summary and OCR, page notes or timestamped chapters. Reruns locate the same toggle and update its generated sections. User-added children are preserved. A companion shows at most 80 pages or chapters; the transcript tool provides the full record. Sync recognizes the companion subtree, so receiving its webhook does not analyze the original media again.
