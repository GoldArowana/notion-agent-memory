# Agent memory

Sync the intended data sources with `kb_sync`. Ordinary Notion pages then participate in recall. Use a scope such as a project name when unrelated work shares one registry. Filtering by scope narrows a search within that registry. The daemon bearer credential grants access across its registered sources.

## Start a session and recall evidence

| Tool                 | Inputs and behavior                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `memory_bootstrap`   | Optional `scope` and `max_tokens` (1–32,768, default 2,000). Builds a local brief with pinned core memories first, followed by salient episodic or procedural summaries. |
| `memory_recall`      | Required `query`. Narrow with `scope`, `tiers`, `modality` and `limit` (1–100, default 10). Use `as_of_iso` and `include_history` to explore earlier beliefs.            |
| `memory_remember`    | Write an observation with `operation_id` and `text`. Optional metadata, media, or reconciliation settings are described below.                                           |
| `memory_supersede`   | Supply a new observation, an `operation_id`, and the `old_page_id` it replaces.                                                                                          |
| `memory_consolidate` | Preview lessons derived from episodic evidence. A commit needs write access and an `operation_id`.                                                                       |

`memory_bootstrap` estimates the cost of its `context` by counting UTF-8 bytes as a conservative token bound. The surrounding JSON fields are outside the budget. Check `omitted_core` when the budget is too small for the pinned set. Bootstrap does not increment recall counters.

Each recall hit retains its Notion page or block link and any PDF page, audio or video time range, heading and neighboring passages. If a query only matches an obsolete term, the server can follow its local supersession chain to the eligible replacement. A hit found this way carries `matched_via: "supersedes"`. By default a recall increments the local access counter once per returned page. Set `reinforce: false` for evaluation runs or repeated polling. Reads and local counter updates are available with Notion writes disabled.

### Recall at a past time

Suppose a project recorded MySQL in January and adopted PostgreSQL on July 1. Superseding the MySQL page with the PostgreSQL observation preserves both pages. Current recall selects the new belief. An `as_of_iso` query for June selects the old one. The validity interval includes its start and excludes its end. At the change instant the new belief applies.

```json
{
  "query": "database engine",
  "scope": "project-a",
  "as_of_iso": "2026-06-30T12:00:00Z",
  "reinforce": false
}
```

Use `include_history: true` (or `include_superseded: true`) for matching predecessors and their supersession links. With `as_of_iso` and history together, results are limited to memories whose validity had begun by that instant. Time travel evaluates validity against the currently indexed pages. A merge has one editable page body, and access counters hold their latest local values. To retain two separately recallable versions of a belief, supersede the first one. Archived and out-of-registry pages stay outside recall.

### Ranking

Recall combines retrieval relevance, importance and activation. The score is `0.65 × relevance + 0.20 × importance + 0.15 × activation`. Relevance is relative to the best retrieval score, or rank-based when a reranker supplied an order. The strongest passage represents each page, with further matches attached as citations.

Activation combines recency with a bounded logarithmic access bonus. For access count `n`, the reinforcement factor is `0.65 + 0.35 × ln(1+n)/(1+ln(1+n))`. Multiply it by `2^(-age_days / effective_half_life)`. Age is measured from the event or the latest eligible access, whichever is later. For a historical query whose latest access occurred after the requested instant, scoring uses the event time and zero reinforcement. A core memory's age factor is always 1.

| Tier         | Typical use                                             | Base half-life |
| ------------ | ------------------------------------------------------- | -------------- |
| `core`       | Pinned preferences, constraints or active project state | No age decay   |
| `episodic`   | Events, interviews, media captures                      | 14 days        |
| `semantic`   | Facts and concepts                                      | 180 days       |
| `procedural` | Reusable workflows or debugging steps                   | 365 days       |

The effective half-life is the tier's base multiplied by `0.5 + importance`. Set `KB_MEMORY_EPISODIC_HALF_LIFE_DAYS`, `KB_MEMORY_SEMANTIC_HALF_LIFE_DAYS` or `KB_MEMORY_PROCEDURAL_HALF_LIFE_DAYS` to adjust the base values.

## Remember or replace a belief

Enable writes and grant the Notion connection insert and update access to the intended data source. For named scopes, add the optional `Scope` property. A new observation defaults to a semantic fact with importance 0.5 and confidence 0.8. Choosing the episodic tier defaults its status to `episode`. Pass `occurred_at` for the actual event and `valid_from` for when the belief takes effect. For a new observation these default to the current time and event time, respectively. Optional `title`, `scope`, `memory_tier`, `epistemic_status`, `importance`, and `confidence` describe the memory. New observations accept the statuses `fact`, `preference`, `hypothesis` and `episode`. Importance and confidence range from 0 to 1.

| Resolution  | Effect                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`    | Create a human-readable page in the primary Notion data source.                                                                                               |
| `merge`     | Pass `target_page_id` to add a refinement to that memory. Existing material keeps its original block IDs.                                                     |
| `supersede` | Pass `target_page_id` to create a replacement. The new page points to the former belief. The former page records its replacement and the end of its validity. |

With an explicit target, the server inherits its scope and tier when omitted, checks that it is an active belief, and guards its content and edit time before mutation. Use a fresh operation UUID for each distinct intent. Retry a lost response using the same UUID, same arguments, and the same service and cache. The operation ledger records the chosen plan and child writes. An uncertain Notion mutation requires verifying the page and its original receipt before continuing. A completed replacement can be inspected through Notion and through the local `supersedes` graph edge.

If someone edits the predecessor after the replacement page has already been created, the service can return HTTP `409` with `memory_review_required` and the page IDs still accessible to the caller. Inspect both pages in Notion before deciding whether a new supersession is warranted. The confirmed draft remains visible in Notion. The memory index excludes drafts tied to this review state from both current and historical recall.

For media evidence, supply a durable `media_url` with optional `modality` and `caption`, or refer to an existing `asset_id`. Mirroring and perception use the configured vault and providers. [Media options](ASSETS.md)

### Optional model-assisted reconciliation

Set `auto_reconcile: true` to ask a configured model to choose between creating, merging, superseding, and recording a no-op for a known observation. Omit explicit `resolution` for this mode. The server searches the same scope and tier, then sends the observation plus titles and excerpts from up to eight eligible pages. Only an offered page ID can be selected. With no candidate, the server creates a new memory directly. A no-op leaves Notion untouched. An invalid or refused decision stops the mutation.

Reconciliation and model-based reflection call `/chat/completions` at `KB_AI_BASE_URL` using `KB_AI_API_KEY`. `KB_MEMORY_MODEL` selects the chat model and otherwise inherits `KB_VLM_MODEL` or defaults to `gpt-4o-mini`. The model must support the strict JSON response schema. Configure this endpoint for the sensitivity of saved notes and transcripts. Reflection sends selected episode evidence. Embedding, reranking and media analysis have their own settings and may also send source material or incur charges. [Provider settings](PERCEPTION.md)

## Consolidate episodes

Preview with `memory_consolidate({"scope":"project-a","since_iso":"2026-06-01T00:00:00Z","dry_run":true})`. Each call proposes at most one semantic or procedural memory. The search starts with recent eligible episodes and can continue to older episodes or later chunks. Each batch covers one scope, up to 12 episodes, eight chunks per episode and 900 characters per excerpt. `since_iso` filters by event time.

With a configured chat provider, even a preview can send episode excerpts and incur a model charge. With no chat provider, the offline extractor proposes an original sentence containing a decision or workflow marker, or one repeated in at least two distinct episodes. A pass may find no qualifying lesson.

Read the proposal and inspect its evidence. To persist a reflection, enable writes and call the tool with `dry_run: false` and a stable operation UUID. A preview leaves its evidence available. A commit selects from the evidence still eligible at commit time. Derived pages carry `epistemic_status: hypothesis` and link back to their episodes through `derived_from_episode` edges. Citations retain the available block, asset, PDF page or time-range locator. A successful claim identifies each cited chunk by ID and content hash, so an unchanged passage can be skipped in later passes.

Automatic reflection is off by default. To schedule it, set `KB_ENABLE_WRITES=true` and a positive `KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS`, then restart the server. The interval applies to the HTTP daemon, a standalone worker or a stdio service while its client keeps it running. The scheduler rotates across scopes and makes at most four new synthesis calls per pass. It skips a previous abstention while both the evidence and provider profile match, and backs off for five minutes after an interrupted call on that batch. The next pass starts one full interval after the previous one finishes.

## Use the HTTP API

Send JSON via POST to `/api/v1/memory/bootstrap`, `/api/v1/memory/recall` or `/api/v1/memory/remember`. Each accepts the corresponding MCP tool's fields. All three require the daemon's bearer token. Remember also requires writes enabled. Use MCP for explicit supersession and consolidation.

With an HTTP daemon listening on loopback and its token in the client's environment, this POSIX-shell command reads the project brief.

```sh
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/bootstrap \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"scope":"project-a","max_tokens":1000}'
```

On a writable test data source, the following creates a semantic memory and looks it up. Run the first command once in a private directory. Keep the resulting file if the remember request needs to be retried.

```sh
node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const memory = {
  operation_id: randomUUID(),
  text: 'The test deployment uses PostgreSQL.',
  resolution: 'create',
};
writeFileSync('remember.json', JSON.stringify(memory), { flag: 'wx', mode: 0o600 });
JS
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/remember \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @remember.json
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/recall \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"query":"PostgreSQL","limit":3,"reinforce":false}'
```

Protect the cache and its backups. They contain page text, queryable history, operation receipts and evidence identifiers. Remote write access is controlled by `KB_ENABLE_WRITES`. [HTTP deployment and Notion permissions](NOTION.md)

To exercise the real HTTP daemon with a disposable local cache and simulated providers, run the integration test from the checkout.

```sh
npm run build
node --test test/cognitive-runtime.test.mjs
```
