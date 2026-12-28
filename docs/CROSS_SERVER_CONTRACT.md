# Cross-Server Contract

**Last Updated:** 2026-12-19

Standards that all MCP servers in this repository should follow for consistent AI agent orchestration.

## Server Inventory

| Server         | Prefix       | Type                    | Account ID Field |
| -------------- | ------------ | ----------------------- | ---------------- |
| dbm-mcp        | `dbm`        | Reporting only          | `advertiserId`   |
| dv360-mcp      | `dv360`      | Management              | `advertiserId`   |
| ttd-mcp        | `ttd`        | Management              | `advertiserId`   |
| gads-mcp       | `gads`       | Management              | `customerId`     |
| meta-mcp       | `meta`       | Management              | `adAccountId`    |
| linkedin-mcp   | `linkedin`   | Management              | `adAccountUrn`   |
| tiktok-mcp     | `tiktok`     | Management              | `advertiserId`   |
| cm360-mcp      | `cm360`      | Management              | `profileId`      |
| sa360-mcp      | `sa360`      | Reporting + conversions | `customerId`     |
| pinterest-mcp  | `pinterest`  | Management              | `adAccountId`    |
| snapchat-mcp   | `snapchat`   | Management              | `adAccountId`    |
| amazon-dsp-mcp | `amazon_dsp` | Management              | `profileId`      |
| msads-mcp      | `msads`      | Management              | `accountId`      |

## Required Tool Categories

What a server must ship depends on its `type` in `registry.json` (`management`, `reporting` or `reporting_conversions`). `scripts/lib/contract-tiers.mjs` checks every server against its tier on each PR.

| Requirement                                                                                               | `management` | `reporting` | `reporting_conversions` |
| --------------------------------------------------------------------------------------------------------- | ------------ | ----------- | ----------------------- |
| `{prefix}_list_entities`, `_get_entity`                                                                   | MUST         | —           | MUST                    |
| `{prefix}_create_entity`, `_update_entity`, `_delete_entity` (or `_remove_entity`)                        | MUST         | —           | —                       |
| `{prefix}_bulk_update_status`, `_validate_entity` (client-side or server-side)                            | MUST         | —           | —                       |
| `{prefix}_get_pacing_status`                                                                              | MUST         | MUST        | MUST                    |
| A reporting tool (`get_report`, `submit_report`, `get_insights`, `get_analytics`, `run_custom_query`)     | SHOULD       | MUST        | MUST                    |
| `{prefix}_insert_conversions`                                                                             | —            | —           | MUST                    |
| `{prefix}_duplicate_entity` (get + create under the hood; no native platform "duplicate" API is required) | SHOULD       | —           | —                       |
| `{prefix}_adjust_bids` (or `_adjust_line_item_bids`)                                                      | SHOULD       | —           | —                       |
| Account discovery (`list_accounts`, `list_ad_accounts`, `list_advertisers` or `list_user_profiles`)       | SHOULD       | —           | —                       |
| `{prefix}_search_tools`                                                                                   | SHOULD       | SHOULD      | SHOULD                  |

`pnpm new:server --type <type>` scaffolds a server of each type as an experimental, read-only server, held to the read rows only until promotion; `--add-write-stubs` adds the type's write stubs ([the guide](guides/adding-a-new-server.md#add-the-write-tools-and-promote)).

**A MUST has no exceptions.** A SHOULD a server does not ship is recorded with its reason in that server's `contract.exceptions` in `registry.json`, and the check fails for an unrecorded gap or for an exception the server no longer needs. To list the current ones:

```bash
node -e 'for (const s of require("./registry.json").servers) for (const e of s.contract?.exceptions ?? []) console.log(s.package, e.requirement, "-", e.reason)'
```

**An experimental server ships its read requirements first.** While a server's registry `status` is `experimental`, only the read rows above apply to it: create, update, delete, bulk status, duplicate, bid adjustment and conversion upload are checked once it is promoted to `stable` (`pnpm promote:server`). It still records an exception for every SHOULD it lacks, write ones included, so promotion needs no new ones. An experimental server is built, tested and conformance-run in CI, but never published or deployed.

Names stay as they are: `gads_remove_entity` and `dv360_adjust_line_item_bids` are accepted variants, because renaming a tool changes its name, its `definitionHash` and, for a governed tool, its contract identity.

### Derived analysis tools (client-side)

- `{prefix}_get_pacing_status` — Compute actual-vs-expected delivery for a campaign flight from **caller-supplied** budget, spend-to-date, and flight dates. This is a **pure derived computation** (spend-vs-time), not a platform endpoint — it does **not** call the platform API. All servers share the same math via `calculatePacingStatus` in `@cesteral/shared`, so results are identical across platforms; only the echoed account/campaign identifier field name differs per platform vocabulary. Twelve servers build the tool with `createPacingTool` (`@cesteral/shared`); dbm keeps its own, because it reads delivery from the Bid Manager API and takes no `spendToDate`. All 13 share the same statuses and input rules (#519): `NOT_STARTED` for a flight that starts after today (UTC), `NOT_APPLICABLE` for a zero budget with a `SPEND_WITHOUT_BUDGET` entry in `warnings` when spend is positive, and the ratio statuses `ON_PACE` / `AHEAD` / `BEHIND` / `SEVERELY_BEHIND` otherwise. A date that is not a calendar day, a flight that ends before it starts, and a negative or non-finite amount are rejected as invalid params.
- Shipped on **all 13** MCP servers: dbm, dv360, gads, meta (original four), plus amazon-dsp, cm360, linkedin, msads, pinterest, sa360, snapchat, tiktok, ttd (ported here). Because it takes its inputs from the caller rather than an endpoint, coverage is uniform — a server exposes it regardless of whether its own API surfaces a native pacing metric. To populate the inputs, callers first read spend from the platform's reporting/insights tool and budget + flight dates from `{prefix}_get_entity`.
- All variants are `readOnlyHint: true` / `openWorldHint: false` and ungoverned (no `cesteral` annotation), so each is a pure add — new `definitionHash`, no change to existing tools.

### Write-body validation

The strictness of the `data:` / `items:` payload validation differs by server, by design:

- **dv360** carries a generated **per-entity schema registry** (`getEntitySchemaForOperation`). `create_entity` / `bulk_create_entities` validate each payload against the per-entity **create** schema on the dry-run (symbolic preview) path, and `update_entity` validates the merged post-state against the **update** schema. Execute mirrors the platform: the DV360 API is the final validator, so a bulk batch keeps partial success.
- **Every other server** accepts write bodies as `z.record(...)` at the tool-input layer and applies **symbolic validation** on the write paths (status-enum / empty-payload guards, added fleet-wide in the create-path and update-path hardening) rather than a full typed per-entity schema. Those platforms have **no equivalent generated per-entity schema source** to validate against, so porting dv360's registry pattern is a per-platform schema-authoring effort, not a mechanical change — tracked as a known limitation rather than a uniform contract guarantee. The platform API remains the authoritative validator on execute.

## Intentional Naming Differences

Some naming differences across servers are intentional and match platform API conventions:

| Concept       | DV360                   | TTD             | Google Ads      | Meta            | LinkedIn        | TikTok             | CM360           | Pinterest       | Snapchat        | Amazon DSP      | MS Ads          |
| ------------- | ----------------------- | --------------- | --------------- | --------------- | --------------- | ------------------ | --------------- | --------------- | --------------- | --------------- | --------------- |
| Delete tool   | `delete_entity`         | `delete_entity` | `remove_entity` | `delete_entity` | `delete_entity` | `delete_entity`    | `delete_entity` | `delete_entity` | `delete_entity` | `delete_entity` | `delete_entity` |
| Bid tool      | `adjust_line_item_bids` | `adjust_bids`   | `adjust_bids`   | `adjust_bids`   | `adjust_bids`   | `adjust_bids`      | N/A             | `adjust_bids`   | `adjust_bids`   | `adjust_bids`   | `adjust_bids`   |
| Status values | `ENTITY_STATUS_ACTIVE`  | `Active`        | `ENABLED`       | `ACTIVE`        | `ACTIVE`        | `ENABLE`/`DISABLE` | `true`/`false`  | `ACTIVE`        | `ACTIVE`        | `RUNNING`       | `Active`        |

### Capability naming variants

Four capabilities carry platform-vocabulary names that differ across servers. Code that enumerates or dispatches by `{prefix}_{verb}_{noun}` must expect **all** of these variants for the same concept — matching a single canonical name will miss servers:

- **Delivery / audience estimate** — `get_delivery_estimate` (dv360, meta, pinterest) · `get_audience_estimate` (snapchat, tiktok) · `get_delivery_forecast` (linkedin) · `get_campaign_forecast` (amazon-dsp)
- **Account listing** — `list_ad_accounts` (linkedin, meta, pinterest, snapchat) · `list_advertisers` (amazon-dsp, dbm, tiktok) · `list_accounts` (gads, msads, sa360) · `list_user_profiles` (cm360)
- **Performance reporting** — `get_report(_breakdowns)` (amazon-dsp, cm360, msads, pinterest, snapchat, tiktok, ttd) · `get_insights(_breakdowns)` (gads, meta, sa360) · `get_analytics(_breakdowns)` (linkedin)
- **Ad preview** — `get_ad_preview` on every management server, except `msads_get_ad_details` (MS Ads exposes ad details rather than a preview endpoint)
- **Targeting discovery** — `get_targeting_options` (linkedin, meta, msads, pinterest, snapchat, tiktok) · `list_targeting_options` (cm360). CM360's tool is a discovery/list read like its siblings; it follows the DCM/CM360 API's `*targeting*` list vocabulary. The name is a **frozen wire identifier** (renaming it would change the published `definitionHash`), so the variant is documented here rather than renamed. **gads deliberately ships no dedicated targeting-discovery tool** — Google Ads exposes its targeting criteria as first-class **queryable resources** (`geo_target_constant`, `language_constant`, `carrier_constant`, `mobile_device_constant`, `operating_system_version_constant`, `topic_constant`, `user_interest`, `detailed_demographic`, `life_event`, …), so `gads_gaql_search` **is** the intended discovery path and is strictly more capable than a fixed-shape options tool (e.g. `SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.country_code FROM geo_target_constant WHERE geo_target_constant.name = 'Paris'`). It pages via `pageToken` like every other GAQL read. A bespoke `gads_get_targeting_options` shim would only re-expose a subset of these resources behind a new frozen wire identifier / `definitionHash` for no capability gain, so the GAQL escape hatch is the documented path rather than a gap. Enumeration code must not expect a `gads_*targeting*` tool. The other servers without the read follow the same rule: **ttd, amazon-dsp, sa360, and dbm ship no targeting-discovery tool at all**, and **dv360 exposes only targeting management** — its `*_assigned_targeting` tools (get/list/create/delete/validate) operate on targeting already assigned to a line item, not a browse of the available option catalog. So "targeting discovery" is genuinely a six-server capability (linkedin, meta, msads, pinterest, snapchat, tiktok) plus cm360's list variant, and enumeration code must not treat its absence elsewhere as a gap.
- **Bulk entity mutation** — `bulk_update_entities` (dv360, ttd, meta, linkedin, tiktok, cm360, pinterest, snapchat, amazon-dsp, msads) · `bulk_mutate` (gads). Google Ads names its batch tool after the platform's `GoogleAdsService.Mutate` verb: `gads_bulk_mutate` is a **superset** that applies heterogeneous create/update/remove operations in a single atomic call, whereas the sibling `bulk_update_entities` tools only batch updates. gads still ships `bulk_create_entities` and `bulk_update_status` alongside it, so the create/update/status coverage is complete under different names.

Each name follows its platform's own API vocabulary, so these are intentional — but they are **not** interchangeable by string, and the [server matrix in README.md](../README.md) is the source of truth for which server exposes which.

### Targeting-discovery pagination

The targeting-discovery reads (`get_targeting_options` / `list_targeting_options`) paginate **only where the underlying platform endpoint actually pages** — pagination is never shimmed onto a non-paging endpoint. Where a tool pages it uses the canonical shared pagination contract (`pagination: PaginationOutputSchema` in the output; caller feeds `pagination.nextCursor` back via the `nextPageInputKey`). The `{prefix}_search_targeting` sibling reads (linkedin, meta, msads, pinterest, snapchat, tiktok) follow the same rule.

| Tool                              | Pages? | Input key   | Mechanism                                                                                                                                                                                                                                   |
| --------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cm360_list_targeting_options`    | ✅     | `pageToken` | CM360 `*targeting*` list `nextPageToken` / `maxResults`.                                                                                                                                                                                    |
| `linkedin_get_targeting_options`  | ❌     | —           | `GET /rest/adTargetingFacets` is a plain GET with no finder and no parameters; it returns the whole facet list in one response.                                                                                                             |
| `snapchat_get_targeting_options`  | ✅     | `cursor`    | Snapchat returns an absolute `paging.next_link` URL; the tool follows it verbatim (same pattern as `snapchat_list_ad_accounts`). Only the interest / postal-code endpoints emit a `next_link`; the geo/country catalogs return in one shot. |
| `meta_get_targeting_options`      | ❌     | —           | `/{account}/targetingbrowse` returns the full targeting-category set in one response.                                                                                                                                                       |
| `pinterest_get_targeting_options` | ❌     | —           | `/v5/targeting_options/{type}` returns the full option set for a type in one response (no `bookmark`).                                                                                                                                      |
| `tiktok_get_targeting_options`    | ❌     | —           | The `/tool/*` catalog endpoints return the full list per option type in one response.                                                                                                                                                       |
| `msads_get_targeting_options`     | ❌     | —           | Served from a static local enum map; the tool makes no upstream call.                                                                                                                                                                       |

The four non-paging platform reads (linkedin, meta, pinterest, tiktok) are documented as single-shot rather than shimmed: their catalogs are returned whole. If a future live-doc verification shows one of those endpoints genuinely pages, thread its native cursor through and switch the tool to the canonical `pagination` output — do not fabricate a cursor over a non-paging response.

## Media / creative-asset upload coverage

`{prefix}_upload_image` / `{prefix}_upload_video` are **effect-class** convenience tools that create a reusable media/creative asset (they return an asset handle referenced by ads, not a canonical entity). Coverage is **not uniform**, and the remaining gaps are API limitations, not omissions — a platform only gets an upload tool where its API actually accepts one. Enumeration code must not assume fleet-wide coverage.

| Server                      | `upload_image`      | `upload_video`           | Notes                                                                                               |
| --------------------------- | ------------------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| dv360-mcp                   | ✅ binary           | ✅ binary                | Uploads bytes via the DV360 asset API (`advertisers/{id}/assets`).                                  |
| gads-mcp                    | ✅ binary           | ⚠️ **YouTube reference** | See below — the video tool references a YouTube video; it uploads no file.                          |
| meta-mcp                    | ✅ binary           | ✅ binary                | Ad-account media library.                                                                           |
| linkedin-mcp                | ✅ binary           | ✅ binary                | Images / Videos API `initializeUpload`; the owner is an organization or person, not the ad account. |
| tiktok-mcp                  | ✅ binary           | ✅ binary                | `/file/image` + `/file/video` upload.                                                               |
| snapchat-mcp                | ✅ binary           | ✅ binary                | Media create → binary POST → poll `READY`.                                                          |
| pinterest-mcp               | ❌ (URL-referenced) | ✅ binary                | Image creatives reference URLs directly; only `/v5/media` (`media_type="video"`) takes an upload.   |
| ttd-mcp                     | ❌                  | ✅ binary                | See below — TTD-hosted video via generate-upload-URL → PUT → create creative.                       |
| amazon-dsp-mcp              | ❌                  | ✅ binary                | See below — Creative Asset Library upload → register.                                               |
| cm360 / msads / sa360 / dbm | ❌                  | ❌                       | Not applicable to these servers' scope.                                                             |

### gads — video assets reference YouTube (no file upload here)

`gads_upload_image` uploads raw bytes (→ `ImageAsset`). A Google Ads video asset is a `YouTubeVideoAsset` that _references_ a video already hosted on YouTube, so `gads_upload_video` takes a **YouTube video ID** (not a file / not a URL) and creates the `YOUTUBE_VIDEO` asset via `assets:mutate`. Callers must host the video on YouTube first. Google Ads does have a binary path to YouTube — YouTubeVideoUploadService (`youTubeVideoUploads:create`, `googleads.media.upload` in v25 Discovery) — but no tool here wraps it. DV360 (a separate Google product) uploads bytes through its own asset API.

### ttd — hosted video upload (three-step)

TTD **can** host video creatives (they need not be third-party VAST-hosted). `ttd_upload_video` runs TTD's documented three-step flow: `POST /v3/creative/generateuploadurlforvideocreative` (returns `VideoUploadUrl`, `VideoContentType`, `VideoUploadAttributes`) → `PUT` the bytes with that content type → `POST /v3/creative` with `TradeDeskHostedVideoAttributes { VideoUploadAttributes, ClickthroughUrl, LandingPageUrl }`. It returns the `CreativeId`. A third-party VAST creative is still available via `ttd_create_entity` (`CreativeType: "video"`, `VastXml`) when the video is hosted elsewhere. **Verification note:** built from TTD's Creative REST guide; not yet run against TTD.

### amazon-dsp — Creative Asset Library upload (three-step)

A DSP video creative references an `assetId` and version from the account's Creative Asset Library. `amazon_dsp_upload_video` runs the three-step flow: `POST /assets/upload {fileName}` (presigned URL, 15-min TTL) → `PUT` the bytes → `POST /assets/register {url, name, assetType: "VIDEO", registrationContext.associatedPrograms[AMAZON_DSP + dspAdvertiserId], …}` (returns `assetId` and `versionId`). Both POSTs send `Amazon-Ads-AccountId`. **Verification note:** built from the Creative Assets OpenAPI file (found through a third-party link); the `PUT` content type is not documented and nothing has been run against Amazon.

## Per-call account allowlist (`X-Cesteral-Allowed-Accounts`)

A caller may send `X-Cesteral-Allowed-Accounts: <id>,<id>,...` on any `/mcp` request, naming the accounts the connection selected. It works in every auth mode and is read per request, so it needs no session state.

| Header                                                     | Effect                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| absent                                                     | No restriction. Existing clients are unaffected.                                        |
| present, ids listed                                        | A tool that targets an account outside the list is refused before any upstream request. |
| present but empty, or any entry empty or not an account id | Every call is refused (fail closed), except the listing tools below.                    |

- **Enforcement.** `assertAccountScope` (the single-account session guard) also checks the account the call acts on, the declared one or else the session-bound one. The tool handler factory checks every account the input names under `advertiserId`, `customerId`, `adAccountId`, `adAccountUrn` and `accountId` (and the plural array forms) before the tool logic starts. `partnerId` is not tested: a partner is not the account a connection selects. Ids compare after dropping `act_`, `urn:li:sponsoredAccount:`, `customers/` and the dashes of `123-456-7890`.
- **Refusal.** The error is `InvalidParams`, and a write tool that declares a write outcome states `refused` (nothing was sent).
- **Exempt: account-listing tools** (`ACCOUNT_LISTING_TOOLS` in `@cesteral/shared`): `amazon_dsp_list_advertisers`, `amazon_dsp_list_profiles`, `cm360_list_user_profiles`, `dbm_list_advertisers`, `dbm_list_partners`, `gads_list_accounts`, `linkedin_list_ad_accounts`, `meta_list_ad_accounts`, `msads_list_accounts`, `pinterest_list_ad_accounts`, `sa360_list_accounts`, `snapchat_list_ad_accounts`, `tiktok_list_advertisers`. They run during account discovery, before an account is selected.
- **Not yet covered.** A tool that states no account in its input and relies on the session-bound account is checked only on tiktok, pinterest, snapchat and amazon-dsp (they call `assertAccountScope`), and on msads. On the other platforms such a tool (for example `meta_get_entity`, and most cm360 tools, which name a `profileId`) is checked only for the empty-header case. Closing that needs each platform's bound account exposed to the guard.
- **msads.** Microsoft Ads pins the account in the `CustomerAccountId` header; a tool's `accountId` argument (or a body `AccountId` in `data` / `additionalParams`) must equal it, else the call is refused before any upstream request.

### The list in `params._meta` (`cesteral/allowedAccounts`, #505)

The header shares Node's 16 KiB request-header limit with the credentials, so a large selection does not fit in it. A caller may also send the list in the `tools/call` request's `params._meta`, under `cesteral/allowedAccounts` (`ALLOWED_ACCOUNTS_META_KEY` in `@cesteral/shared`), as an array of the same account ids. The body may be 10 MB.

| Header             | `_meta` list | The call runs under                                       |
| ------------------ | ------------ | --------------------------------------------------------- |
| absent             | absent       | No restriction.                                           |
| absent             | ids          | The `_meta` list.                                         |
| ids                | absent       | The header list.                                          |
| ids                | ids          | The **intersection** (after the id normalisation above).  |
| `@meta`            | ids          | The `_meta` list.                                         |
| `@meta`            | absent       | Nothing: every call is refused, except the listing tools. |
| empty or malformed | anything     | Nothing: every call is refused, except the listing tools. |
| anything           | malformed    | Nothing: every call is refused, except the listing tools. |

- **Either source only narrows.** Neither can add an account the other leaves out, and an empty intersection refuses every call. A `_meta` key a client slips past the caller can only take accounts away.
- **Malformed `_meta`** is anything but a non-empty array of account ids (a string, an empty array, a number, an entry that is not an account id). It is refused whole and never cut.
- **`@meta`** is the header value for "the list is in the body". It is not an account id, so a connector that predates this section reads it as malformed and refuses every call: moving the list out of the header can never widen access on an older connector.
- **Per call, per authenticated request.** The tool handler factory works out each call's list from that request's header and that call's `_meta`, and keeps it in the call's own request context. It is never stored on the session, the principal-keyed services or a cache, so one call's selection never applies to another call. The session-bound account (`assertAccountScope`) is checked against the same list.
- **Negotiation.** The discovery card (`/.well-known/mcp/server-card.json`) declares support in `account_selection`: `{ version: 1, header, metaKey, headerValueForMetaOnly: "@meta", combine: "intersection" }`. A caller should move the list out of the header only for a connector whose card says so, and keep sending the full header to any other.
- **Contract schema.** The key lives on the request, like `cesteral/timeBudgetMs`, so no tool definition hash moves.

## Per-call time budget (`cesteral/timeBudgetMs`)

A caller may send how much time a governed write has left in the `tools/call` request's `params._meta`, under `cesteral/timeBudgetMs` (`TIME_BUDGET_META_KEY` in `@cesteral/shared`, beside `UNTRUSTED_RESULT_META_KEY`). The connector then stops queueing and retrying once a further step cannot finish in time, instead of working on after the caller has given up (it does not cancel when the client disconnects).

| Value                                                     | Effect                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------- |
| absent                                                    | No budget. Behaviour is exactly as before, so older clients keep working. |
| a whole number of milliseconds, `1` to `900000` (15 min)  | The budget. It is **relative**, so the two clocks never have to agree.    |
| anything else (string, float, `0`, negative, over 15 min) | Ignored, as if absent. Never clamped, never an error.                     |

- **Clock.** The connector starts its own monotonic clock (`performance.now()`, never `Date.now()`) when the request arrives. It works on both protocol eras: the key is read from `params._meta`, which both carry.
- **Where it is enforced** (the shared layer, so a tool passes nothing by hand; the budget travels in the request's `AsyncLocalStorage` context): `RateLimiter.consume` refuses a queue wait that would cross the deadline, before it reserves a slot. `executeWithRetry` checks before every attempt, clamps each attempt's fetch timeout to the time left and never sleeps a backoff past the deadline. `fetchWithTimeout` (every upstream request) clamps its timeout and will not start with too little time. `pollUntilComplete` stops polling at the deadline. "Too little" is under 2 s (`TIME_BUDGET_MIN_ATTEMPT_MS`).
- **Token refresh.** A token fetch keeps its own timeout, because one refresh is shared by every caller waiting on it. Only a caller's wait for it is bounded by its budget.
- **Reads.** A read made after a write may have left (the after-snapshot read) must leave 2 s for the answer to travel, so a short budget skips it instead of losing the write's answer. A skipped read is logged (`time_budget_reads_skipped`) and counted on the tool span; the write's outcome is unchanged.
- **How a stop is answered.** `DeadlineExceeded`, JSON-RPC code **-32008**, with `data.reason`:
  - `deadline_before_dispatch`: no request that could change anything had been sent. A declared write tool states `refused` with `pre_dispatch` evidence.
  - `deadline_after_dispatch`: a write request may have left (a stop before a re-send, a poll after the write). `unknown`, never `applied`. A multi-step upload that stops polling answers `unknown` with its media or job id as the `operationId`.
  - `data` also carries `stage`, `budgetMs`, `elapsedMs`, `remainingMs`, `requiredMs` and `nextAction`.
- **Bulk rows** track on their own whether a write left, so a row stopped before its own request is `refused` while a sibling that already wrote is not.
- **Card.** `operational.writeDuration.honoursTimeBudget` says whether the server does all of this, and `timeBudgetMetaKey` names the key. It is false only for a server with no write tool (`dbm-mcp`). `scripts/lib/time-budget-coverage.test.mjs` keeps a server that claims it from sending a request past the shared layer.
- **Contract schema.** The key lives on the request, not in a tool annotation, a snapshot or the manifest, so `@cesteral/contract-schema` is unchanged and no tool definition hash moves.

## Required Tool Structure

Every tool definition object passed to `registerToolsFromDefinitions()` must include these required fields:

- `name` — Tool name following `{prefix}_{action}` pattern
- `description` — Tool description (>10 chars)
- `inputSchema` — A `z.object` (optionally with `.superRefine`), never a top-level `z.discriminatedUnion` / `z.union`, which the SDK would publish as an empty input schema (`scripts/lib/input-schema-wire.test.mjs`); the factory calls `.parse()` on it for input validation
- `logic` — Async handler function `(input, context, sdkContext?) => Promise<any>`

These fields are strongly recommended and present in all current tool definitions:

- `title` — Human-readable display title (forwarded to MCP SDK as the tool's display name)
- `outputSchema` — A `z.ZodTypeAny` instance describing the structured return type; when present, the factory returns `structuredContent` alongside `content` (MCP Spec 2025-11-25)
- `inputExamples` — Array of `{ label: string, input: Record<string, unknown> }` objects; embedded into the tool description as a markdown Examples section for universal MCP client compatibility
- `annotations` — Object with any combination of `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` booleans (all current tools provide all four)
- `responseFormatter` — Function `(result, input?) => ContentBlock[]` to format the tool response; when absent, the factory serializes the result to JSON text

### Description Convention for Enum-Keyed Fields

Tools whose `inputSchema` accepts a field bound to a published platform enum (status, objective, optimization-goal, match-type, etc.) **must end their description** with a sentence pointing the model at the resource that lists the valid values:

```
Valid values: see resource `<uri-template-or-uri>`.
```

This keeps the registered `inputSchema` small (no inline enum tables) while preserving discoverability — the model fetches the resource on demand instead of paying the enum-listing tax on every `tools/list` round-trip.

Established field-rule resources:

| Server    | URI template                       | Backed by                                                          |
| --------- | ---------------------------------- | ------------------------------------------------------------------ |
| ttd-mcp   | `field-rules://ttd/{entityType}`   | `packages/ttd-mcp/src/mcp-server/resources/utils/field-rules.ts`   |
| meta-mcp  | `field-rules://meta/{entityType}`  | `packages/meta-mcp/src/mcp-server/resources/utils/field-rules.ts`  |
| msads-mcp | `field-rules://msads/{entityType}` | `packages/msads-mcp/src/mcp-server/resources/utils/field-rules.ts` |

Each resource returns JSON `{ entityType, requiredOnCreate, optionalEnums?, readOnlyFields?, ... }` with `FieldRule[]` entries (`field`, `expectedType`, `hint?`, `suggestedValues?`). The same tables back the corresponding `{platform}_validate_entity` tool, so server-side validation and client-side discovery share a single source of truth.

When adding a new templated resource, pass it in the `templatedResources` list a server's `server.ts` hands to `createPlatformMcpServer()` (see `packages/ttd-mcp/src/mcp-server/server.ts`), which registers it with `registerTemplatedResourcesFromDefinitions()`. Provide a `list` callback so clients can enumerate concrete URIs through the standard MCP `resources/list` flow.

## Tool Discovery Flow

Every server exposes a `{prefix}_search_tools` dispatcher (built with `createToolSearchTool` from `@cesteral/shared`) that ranks the server's own registry against a natural-language query. Use it to land on the right tool in one round-trip instead of paging through the full inventory.

**Recommended discovery flow:**

1. **Search** — call `{prefix}_search_tools({ query: "<what you want to do>" })` for narrowing.
2. **Invoke** — call the matched tool with concrete arguments.
3. **Recover** — on validation or lookup error, follow the structured `nextAction` hint in the error payload (often a `read-resource` directive pointing at an `entity-schema://{prefix}/…` or enum resource).

The search tool excludes itself from results. Returned items carry `name`, `title`, `description` (truncated to first paragraph), `score`, and `matchedTokens`. The full registry is still listable via the standard MCP `tools/list` request — search is a convenience, not a replacement.

### Worked example (TTD)

```jsonc
// 1. Search
{ "tool": "ttd_search_tools", "input": { "query": "create a campaign" } }
// → results include "ttd_create_entity" (ttd_bulk_create_entities currently ranks first)

// 2. Invoke
{ "tool": "ttd_create_entity", "input": { "entityType": "campaign", "data": { ... } } }

// 3. On validation error, response includes:
//    { "nextAction": { "kind": "read-resource", "uri": "field-rules://ttd/campaign" } }
//    Read that resource, fix the payload, retry.
```

## Idempotency key

A write tool may declare `cesteral.acceptsIdempotencyKey: true` (optional boolean, default `false`; `@cesteral/contract-schema` 2.5.0). The declaration means: **deduplicate on the `Idempotency-Key` header and replay the stored result.** A repeated key returns the result the first call stored, without a second write. A caller may resend a write whose answer was lost only when the tool declares it; for every other tool a lost answer is an unknown outcome. No tool declares it today, so nothing reads the header yet: a tool must implement the deduplication before it sets the flag. The flag is not part of the executable args, so it never enters an `actionHash`.

## Bulk Result Conventions

Every tool that writes several items in one call returns the same three keys, so a client reads one shape: `*_bulk_create_entities`, `*_bulk_update_entities`, `*_bulk_update_status`, `*_adjust_bids` (dv360: `dv360_adjust_line_item_bids`), `ttd_archive_entities`, `ttd_bulk_manage_bid_lists`, and `delete_entity` on the servers whose input is `entityIds[]` (amazon-dsp, msads, pinterest, snapchat, tiktok). `scripts/lib/fleet-naming-shape.test.mjs` enforces it from the fleet snapshot.

- `results[]` — one item per input item; each carries
  - `success: boolean`
  - `error?: string` (present when success is false)
  - `outcome: "applied" | "refused" | "unknown"` — what the row's write did (contract-schema 2.6.0, `bulkRowOutcomeFieldsSchema`). `applied` exactly when `success` is true. A failed row is `refused` only when it is shown not to have happened (a check before the row's request, or the platform's definitive rejection of it) and `unknown` for anything else: a timeout, a lost reply, a 5xx, an unrecognized 4xx, a re-sent write that ended in a 4xx. A caller that cannot read `outcome` treats a failed row as `unknown`, never as not applied. Tools adopt it as they declare `writeOutcomeVersion` (`scripts/lib/write-outcome-exceptions.json` lists those that have not); until then a tool's rows carry no `outcome`.
  - the item's identifier under the key its entity uses (`entityId`, `entityUrn`, `adGroupId`, `lineItemId`, or `index` for a create that has no id yet; where `index` (the item's zero-based position in the request) is the only reference a row carries, a failed create has no entity id to report)
- `successCount: number` — items that succeeded
- `failureCount: number` — items that failed
- `timestamp: string` (ISO 8601)

On a dry run and on a declined confirmation `results` is `[]` and both counts are `0`; on an execute `successCount + failureCount === results.length`.

Some tools add fields beside the three; none replaces them:

- `totalRequested: number` (or `totalItems` on msads and `ttd_bulk_manage_bid_lists`) — items submitted
- `successful[]` / `failed[]` — typed sub-arrays with enriched fields (e.g. previousStatus, newStatus); dv360 bulk tools
- a per-tool context field (`entityType`, `targetStatus`, `operation`, `reason`)

Changed in the 2026-11 contract bump (#235, #248), no aliases kept: `created`/`updated`/`failed` (cm360), `totalSucceeded`/`totalFailed` (adjust_bids, amazon delete), `succeededCount`/`failedCount` (pinterest and snapchat delete), `succeeded`/`failed` (`ttd_bulk_manage_bid_lists`), `totalSuccessful`/`totalFailed` (dv360 adjust), `deletedCount`/`failedCount`/`result` (msads delete), `adjustmentCount`/`result` (msads adjust_bids) became `successCount`/`failureCount`/`results`.

### Per-row changed values (#514)

A bulk or bid-adjust row reports what it changed, not the entity it wrote. The shape is `rowChangedValuesShape` and `BulkProjectedRowSchema` in `@cesteral/shared` (`utils/mcp/changed-values.ts`):

- `changed?: { field, previous?, new, valueOmitted? }[]` — on each applied `results[]` row of a real write, `field` as the platform's dot path. A server makes no upstream call only to fill it: where the write already reads the entity (dv360 updates, every status change that is a read-modify-write, a bid adjustment that reads its current bid or currency), it lists each written field whose value differs, `previous -> new` (`buildChangedValues`), and is `[]` when nothing differed. Where the write does not read (a partial PUT or PATCH, such as the ttd and cm360 bulk updates), it lists each written field with `new` only, from the platform's answer (`buildWrittenValues`), or, where the answer carries no entity or leaves a field out (linkedin, msads, pinterest, tiktok, meta, gads, amazon), from the request it accepted (`buildAcceptedValues`); the dry run is where to get `previous`. A row that failed or could not be read carries no `changed`: no value is guessed. An unset field reads as `null`, except where a read can leave a field out without that meaning it is unset (msads unless asked with `ReturnAdditionalFields`, tiktok, meta, gads, amazon): there a field the read does not answer is listed with no `previous` (`buildReadChangedValues`).
- `changedOmitted?: number` — fields past the first 25 on a row; a value longer than 512 characters of JSON is listed with `valueOmitted: true` and no values. Read the entity for those.
- On a dry run `results` stays `[]` (above), and the same entries go on `projectedRows[]`: `{ index, entityId?, projected: true, changed? | error? }`, one per input item, with `previous` from a read and `new` from the symbolic apply. A dry run is an explicit ask for a preview, so it reads each row even where the real write would not (one read per item, or one request for the whole batch where the platform reads many ids at once, as tiktok, gads and amazon do with `batchedEntityReader`, on the same rate limit; a batch the limiter would refuse is not read).

The full entity is no longer echoed on a row that carries `changed`. Adopted so far by `dv360_bulk_update_entities`, `dv360_bulk_update_status` and `dv360_adjust_line_item_bids` (whose dry-run `successful[]` rows also carry `projected: true`), `ttd_bulk_update_entities`, `ttd_bulk_update_status`, `ttd_adjust_bids`, `cm360_bulk_update_entities`, `cm360_bulk_update_status` and the `bulk_update_entities`, `bulk_update_status` and `adjust_bids` tools of pinterest, snapchat, linkedin, msads, tiktok, meta and amazon, and `gads_bulk_update_status` and `gads_adjust_bids`. `gads_adjust_bids` returns `projectedRows[]` beside its older `projectedBids[]`.

`gads_bulk_mutate` keeps Google's native `GoogleAdsService.Mutate` response (`mutateResult`, `operationCount`) in place of a per-item `results[]`, so it is outside the `results[]` rule. In atomic mode (the default) the batch succeeds or fails as a whole; with `partialFailure: true` the native response carries per-operation outcomes and `partialFailureError`. It still reports `successCount` and `failureCount`, derived from that response.
