# Search inside images, documents and recordings

## Enable a provider

AI analysis is optional. With neither API key set, `kb_status.ai_provider.status` is `unconfigured`. Sync, mirroring, ordinary search and reading previously cached transcripts still work. A configured background worker will send eligible mirrored media to the endpoints selected below. For manual processing, run the stdio server without a background interval or webhook listener and call `kb_analyze_assets` yourself.

| Setting                                             | Purpose                                                                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KB_AI_BASE_URL`, `KB_AI_API_KEY`, `KB_VLM_MODEL`   | OpenAI-compatible vision chat completions. Defaults to the OpenAI v1 base and model name `gpt-4o-mini`.                                                                      |
| `KB_ASR_BASE_URL`, `KB_ASR_API_KEY`, `KB_ASR_MODEL` | OpenAI-compatible audio transcriptions with `verbose_json` segment timestamps. Defaults to the vision base and model name `whisper-1`. A separate base requires its own key. |
| `KB_AUTO_ENRICH_NOTION`                             | Set to `true` together with `KB_ENABLE_WRITES=true` for automatic companion notes. The default is `false`.                                                                   |

Set the model IDs to ones the endpoint serves. A local server can use loopback HTTP and an explicit local key value. Remote endpoints require HTTPS. Provide the keys through the server's private environment. Check `kb_status.ai_provider.vision` and `.asr` to see which capabilities are configured. A provider must support the requested input and response types. [File transcription](https://developers.openai.com/api/docs/guides/speech-to-text) and [PDF inputs](https://developers.openai.com/api/docs/guides/pdf-files).

## Cloud inference

For cloud vision, transcription and embeddings, set these values in the knowledge server’s private environment. Supply `KB_AI_API_KEY` from the OpenAI project that should pay for this work. The shared base lets all three clients use that key. A separate Jina key enables the optional reranker. It receives the query and text of up to 30 shortlisted chunks. [OpenAI vision model](https://developers.openai.com/api/docs/models/gpt-4o-mini), [OpenAI embeddings](https://developers.openai.com/api/docs/guides/embeddings), [Jina reranker](https://jina.ai/reranker/).

```dotenv
KB_AI_BASE_URL=https://api.openai.com/v1
KB_VLM_MODEL=gpt-4o-mini
KB_ASR_MODEL=whisper-1
KB_EMBEDDING_MODEL=text-embedding-3-small
# Optional, for models that support a requested output width
# KB_EMBEDDING_DIMENSIONS=1536
# Optional, requires KB_RERANK_API_KEY
# KB_RERANK_BASE_URL=https://api.jina.ai/v1
# KB_RERANK_MODEL=jina-reranker-v2-base-multilingual
```

The ASR client requests `verbose_json` and segment timestamps. OpenAI lists February 26, 2027 as the shutdown date for its hosted `whisper-1`. The local Whisper example below implements the same request contract. [OpenAI file transcription](https://developers.openai.com/api/docs/guides/speech-to-text).

The embedding endpoint defaults to `KB_AI_BASE_URL`. Set `KB_EMBEDDING_BASE_URL` and `KB_EMBEDDING_API_KEY` for a different service. A dedicated embedding key with no model selects `text-embedding-3-small`. Use an explicit model ID for other providers. Reranking requires `KB_RERANK_MODEL` and defaults to the embedding endpoint. Credentials are inherited only between identical normalized API bases. Leave `KB_EMBEDDING_DIMENSIONS` unset for providers that require their native output width.

## Local inference on an RTX 4090

These examples run the Node knowledge server and model servers on the same Linux host or in the same WSL2 distribution. Here `127.0.0.1` is the knowledge server’s loopback interface. For a knowledge server on a different machine, use private forwarding to those loopback ports, or an authenticated HTTPS service with a dedicated key. Keep model servers on loopback. Ollama's local API accepts keyless requests. vLLM accepts a `VLLM_API_KEY` environment variable for its model APIs. [Ollama API compatibility](https://docs.ollama.com/api/openai-compatibility), [vLLM security](https://docs.vllm.ai/en/latest/usage/security/).

In the knowledge server’s private environment, configure the services you use. Set `KB_AI_API_KEY`, `KB_ASR_API_KEY` and `KB_RERANK_API_KEY` to the respective vLLM server secrets. Leave `KB_EMBEDDING_API_KEY` empty for the local Ollama service.

```dotenv
KB_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
KB_EMBEDDING_MODEL=bge-m3
KB_AI_BASE_URL=http://127.0.0.1:8000/v1
KB_VLM_MODEL=vision-local
KB_ASR_BASE_URL=http://127.0.0.1:8001/v1
KB_ASR_MODEL=asr-local
KB_RERANK_BASE_URL=http://127.0.0.1:8002/v1
KB_RERANK_MODEL=rerank-local
```

On the GPU host, start Ollama on its default loopback port and run `ollama pull bge-m3`. Install vLLM's audio dependencies if serving Whisper.

Launch each selected vLLM service in its own terminal or service unit. In each process, set `VLLM_API_KEY` to the secret configured for that port on the Node server. Each line starts a foreground process. On a shared GPU, choose the services and GPU memory budgets that fit the card. Start with embeddings alone, measure free memory with `nvidia-smi`, then add one model at a time. vLLM's `--gpu-memory-utilization` applies per process. Allow room for model weights, KV cache, activations and other applications. Run perception separately from interactive search when the models cannot remain resident together. [vLLM serving options](https://docs.vllm.ai/en/stable/cli/serve/).

```sh
vllm serve Qwen/Qwen2.5-VL-3B-Instruct --host 127.0.0.1 --port 8000 --served-model-name vision-local --max-model-len 8192
vllm serve openai/whisper-large-v3-turbo --host 127.0.0.1 --port 8001 --served-model-name asr-local
vllm serve BAAI/bge-reranker-v2-m3 --runner pooling --host 127.0.0.1 --port 8002 --served-model-name rerank-local
```

The knowledge server appends `/embeddings`, `/chat/completions`, `/audio/transcriptions` and `/rerank` to their respective bases. It sends images as data URLs. Install Poppler on the Node host for page-level PDF preparation with image-only vision models. FFmpeg also runs on the Node host when preparing audio and video. [Ollama BGE-M3](https://ollama.com/library/bge-m3), [vLLM multimodal input](https://docs.vllm.ai/en/latest/features/multimodal_inputs/), [vLLM transcription](https://docs.vllm.ai/en/latest/serving/online_serving/speech_to_text/), [vLLM scoring](https://docs.vllm.ai/en/stable/models/pooling_models/scoring/).

## Verify indexing

After syncing a sample page, call `kb_index_embeddings` with `{"page_id":"<page UUID>"}`. The first run reports chunks embedded and provider calls. Repeat the same call to see the cache hits and zero embedding calls for unchanged content. A nonempty title counts as a chunk. To include the entire active collection, pass `{}`. Check `kb_status.embeddings` for `totalChunks`, `embeddedChunks`, `embeddingModel` and `hybridSearchReady`. Readiness begins with the first current vector. Full coverage requires equal counts. An on-demand pass reports pending chunks if another worker owns a page or a request failed.

Indexing groups up to 64 inputs per request. A long OCR or document chunk is split on Unicode character boundaries into passages of at most 4,096 UTF-8 bytes. The index pools their unit vectors by byte length and retains the original block, page or timestamp citation. Queries using `mode: "semantic"` call the embedding provider. Use `mode: "lexical"` and `rerank: false` for a provider-free search. A changed embedding endpoint, model or configured width selects a distinct vector space. Give processes sharing one SQLite cache matching provider settings.

## Analyze and retrieve

1. Sync and mirror a page. Call `kb_analyze_assets` with `{"page_id":"<page UUID>"}`, or supply an `asset_id`. An empty object drains due analysis jobs. The result reports analyzed assets, cache hits, chunks created, companion updates and failures.
2. Use `kb_search` with an ordinary phrase from the diagram, PDF or conversation. A media hit includes the citing Notion block and heading path. PDF hits carry a one-based `page_number`. Audio and video hits carry `start_ms`, `end_ms` and a readable `time_range`.
3. Call `kb_get_timeline_or_transcript` with one asset or block ID. Supply a page number for a PDF or a millisecond range for a recording. For example, `{"asset_id":"<asset ID>","start_ms":120000,"end_ms":180000}` returns material overlapping the third minute. Results include the summary, original segments and grouped chapters. Timestamps refer to the source media; the block link opens the citation in Notion.

Images retain OCR text, a structural description and suggested tags. Poppler's optional `pdftotext` can read embedded text page by page. Scanned pages can use `pdftoppm` and vision; a PDF-capable endpoint can handle the original document when local preparation is unavailable. An inline image or whole-PDF request has a 16 MiB binary limit. Audio uses a file-backed multipart upload. For video, optional FFmpeg prepares 16 kHz mono speech and samples up to 24 timestamped thumbnails. Without FFmpeg, a configured transcription endpoint can receive its supported container directly. An endpoint's upload limits and supported codecs still apply.

With FFmpeg installed, audio inputs larger than 24 MiB can be encoded as 16 kHz mono MP3 and uploaded in approximately 20-minute parts. The transcript uses the encoder's actual start time for each part, preserving absolute timestamps and speaker labels. Local encoding is bounded to twelve hours of media and a five-minute native-tool budget. Without FFmpeg the original file is submitted directly and the endpoint's upload limit applies.

The timeline keeps the provider's segment boundaries and speaker labels when available. Retrieval windows favor sentence breaks, roughly 30–120 seconds and up to about 600 estimated tokens. Long silences stay separate. Very short recordings and indivisible long segments keep their observed times. Visual notes use observed frame times, including during silence.

## Cache, retries and companion notes

SQLite schema 5 introduced one extraction per verified vault SHA-256 and separate `content_chunks` for its references. Schema 6 adds `chunk_embeddings` and durable per-page indexing jobs. Each chunk carries its own text hash and token estimate. Search exposes that hash as `chunk_content_hash`. Use the page’s `content_hash` for guarded edits. Archiving a page removes its active hits. Reading a local-only asset uses its page-scoped handle and cached extraction. A Notion companion requires a native media block.

Repeated analyses reuse the extraction, including across processes sharing the same cache. A video may require several provider requests for its audio and sampled frames. `force_reanalyze: true` authorizes another inference. If a provider may have accepted a request but its result could not be recorded, telemetry flags `requiresForceReanalyze`. Inspect the failure before authorizing another charge. Independent machines with separate SQLite caches account for their own requests.

To publish one companion, enable writes and pass `writeback_to_notion: true`. The service inserts a toggle beside the original media, with a summary and OCR, page notes or timestamped chapters. Reruns locate the same toggle and update its generated sections. User-added children are preserved. A companion shows at most 80 pages or chapters; the transcript tool provides the full record. Sync recognizes the companion subtree, so receiving its webhook does not analyze the original media again.
