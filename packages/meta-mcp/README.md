# @cesteral/meta-mcp

Meta Ads MCP server: campaign management, insights, targeting discovery, bulk operations and media uploads through the Meta Graph API (default `v27.0`), with per-session Bearer token authentication.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and Meta Ads API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=meta-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Meta%20Ads%20MCP)

## Features

- **Per-session Bearer token auth** via `MetaBearerAuthStrategy` (validates tokens against `GET /me`)
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **Dry runs** on every write tool (`dry_run: true`) and on `meta_submit_report`
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via the shared `RateLimiter` (20/min default per process, override with `META_RATE_LIMIT_PER_MINUTE`; writes cost 3x). Buckets are per Graph user (the token's `/me` id): one for calls on a named ad account per account, one for everything else, so one tenant's traffic never queues another's
- **Structured logging** via Pino
- **MCP Resources** for entity schemas, examples, field rules, insights reference, and targeting reference
- **MCP Prompts** for campaign setup, insights reporting, targeting discovery, bulk operations, duplication, creative upload, troubleshooting, and schema exploration

## MCP Tools

31 tools, listed in registration order. Every write tool accepts `dry_run` (boolean, default `false`): it validates the request and returns the would-be result under `dryRun` without calling Meta.

### Core CRUD

#### 1. `meta_list_entities`

List Meta Ads entities with optional filtering and cursor-based pagination.

**Parameters:**

- `entityType` (string, required): Type of entity to list
- `adAccountId` (string, required): Ad Account ID (with or without `act_` prefix)
- `fields` (string[], optional): Field names to return (defaults to common fields for the entity type)
- `filtering` (array, optional): Filter objects in Meta filtering format, e.g. `[{field:'status',operator:'IN',value:['ACTIVE']}]`
- `limit` (number, optional): Results per page (1-100, default 25)
- `after` (string, optional): Cursor for next page

#### 2. `meta_get_entity`

Get a single Meta Ads entity by ID.

**Parameters:**

- `entityType` (string, required): Type of entity to retrieve
- `entityId` (string, required): The entity ID
- `fields` (string[], optional): Field names to return

#### 3. `meta_create_entity`

Create a new Meta Ads entity.

**Parameters:**

- `entityType` (string, required): Type of entity to create
- `adAccountId` (string, required): Ad Account ID
- `data` (object, required): Entity fields as key-value pairs
- `dry_run` (boolean, optional)

#### 4. `meta_update_entity`

Update an existing Meta Ads entity (POST with PATCH semantics).

**Parameters:**

- `entityType` (string, optional): Type of entity to update (informational only, not used in API call)
- `entityId` (string, required): The entity ID to update
- `data` (object, required): Fields to update as key-value pairs
- `dry_run` (boolean, optional)

#### 5. `meta_delete_entity`

Delete a Meta Ads entity.

**Parameters:**

- `entityType` (string, required): Type of entity to delete
- `entityId` (string, required): The entity ID to delete
- `dry_run` (boolean, optional)

### Account

#### 6. `meta_list_ad_accounts`

List ad accounts accessible to the authenticated user.

**Parameters:**

- `fields` (string[], optional): Field names to return (defaults to id, name, account_status, currency, timezone_name, amount_spent, balance)
- `limit` (number, optional): Number of accounts to return (1-100)
- `after` (string, optional): Pagination cursor from previous response

#### 7. `meta_list_pixels`

List an ad account's Meta Pixels (`GET /act_{id}/adspixels`), to check whether tracking is set up and when each pixel last fired. It returns id, name, creation_time, last_fired_time, is_unavailable, enable_automatic_matching and first_party_cookie_status. A pixel without `last_fired_time` is not known to have fired.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID (with or without `act_` prefix)
- `limit` (number, optional): 1-100
- `after` (string, optional): Pagination cursor

#### 8. `meta_list_activities`

List an ad account's change history (`GET /act_{id}/activities`). The result states the window asked for. An empty answer means none was returned for that window and says nothing about other times; for an account in a business, Meta may need `businessId`. `extra_data` is parsed when it is JSON; amounts in it are unconverted, as Meta reports them. `actor_name` is a person's name.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID (with or without `act_` prefix)
- `since`, `until` (string, optional): ISO 8601 with offset. `until` defaults to now, `since` to 7 days before `until`
- `category` (string, optional): `ACCOUNT`, `AD`, `AD_KEYWORDS`, `AD_SET`, `AUDIENCE`, `BID`, `BUDGET`, `CAMPAIGN`, `DATE`, `STATUS` or `TARGETING`
- `objectId` (string, optional): Sent as `oid`. It is in Meta's generated spec, but Meta's reference pages do not describe it, so check `object_id` on the entries returned
- `businessId` (string, optional): Sent as `business_id`. Meta's ad set activity reference says it is required once the ad account is associated with a business; the ad account edge's page says nothing
- `limit` (number, optional): 1-100
- `after` (string, optional): Pagination cursor. Pass `since` and `until` as the first page reported them

**Permissions for both:** Meta's reference pages for these two edges name none. Meta's [authorization page](https://developers.facebook.com/documentation/ads-commerce/marketing-api/get-started/authorization) gives `ads_read` for reading ad accounts you own or were granted. A refusal comes back as Graph error 200.

### Insights

> The Meta reporting tools (`meta_get_insights`, `meta_get_insights_breakdowns`, `meta_download_report`) return data using the shared bounded report-view contract: `mode` (`"summary"` default — headers + counts + 10-row preview, or `"rows"` for a paginated rows page), `columns` (project to selected columns), `offset` (zero-based pagination; not on `meta_download_report`, which pages by `cursor`), `maxRows` (page size; default 10 for summary, 50 for rows; hard cap 200), and `aggregateBy` / `aggregateMetrics` (group rows and aggregate the other columns with `sum`, `avg`, `count`, `min` or `max`). The upstream Meta page size is derived from these. `includeComputedMetrics` (boolean, default `false`) appends `cpa`, `roas`, `cpm`, `ctr` and `cpc` columns computed from the raw metrics.

#### 9. `meta_get_insights`

Get performance insights for a Meta Ads entity (account, campaign, ad set, or ad).

**Parameters:**

- `entityId` (string, required): Entity ID (`act_XXX`, campaign, ad set, or ad ID)
- `fields` (string[], optional): Metrics/fields to return (defaults to common metrics)
- `datePreset` (string, optional): Date preset (`today`, `yesterday`, `last_7d`, `last_30d`, etc.)
- `timeRange` (object, optional): Object with `since` and `until` (YYYY-MM-DD); mutually exclusive with `datePreset`
- `timeIncrement` (string, optional): Granularity (`1` for daily, `7` for weekly, `monthly`, `all_days`)
- `level` (string, optional): Aggregation level (`account`, `campaign`, `adset`, `ad`)
- `after` (string, optional): Cursor for next upstream page
- `includeComputedMetrics`, `mode`, `columns`, `offset`, `maxRows`, `aggregateBy`, `aggregateMetrics` (optional): see note above

#### 10. `meta_get_insights_breakdowns`

Get performance insights broken down by dimension (age, gender, country, device, etc.).

**Parameters:**

- `entityId` (string, required): Entity ID to get insights for
- `breakdowns` (string[], required): Breakdown dimensions (e.g., `['age', 'gender']`)
- `fields` (string[], optional): Metrics to return
- `datePreset` (string, optional): Date preset
- `timeRange` (object, optional): Object with `since` and `until`
- `timeIncrement` (string, optional): Time granularity
- `level` (string, optional): Aggregation level
- `actionAttributionWindows` (string[], optional): Attribution windows (e.g., `['1d_click', '7d_click']`)
- `after` (string, optional): Cursor for next upstream page
- `includeComputedMetrics`, `mode`, `columns`, `offset`, `maxRows`, `aggregateBy`, `aggregateMetrics` (optional): see note above

#### 11. `meta_get_available_metrics`

List the Insights metrics, breakdowns and action breakdowns available (static catalog), grouped by category. Use it to discover valid `fields` before calling the insights tools.

**Parameters:**

- `level` (string, optional): `account`, `campaign`, `adset`, or `ad` (the catalog is currently identical across levels)

### Async Reporting

#### 12. `meta_submit_report`

Submit an async insights report (`POST /{id}/insights` with `async=1`) and return a `reportRunId` immediately.

**Parameters:**

- `entityId` (string, required): Account (`act_XXX`), campaign, ad set, or ad ID
- `fields`, `datePreset`, `timeRange`, `timeIncrement`, `level`, `breakdowns` (optional): As for `meta_get_insights` (`datePreset` and `timeRange` are mutually exclusive)
- `dry_run` (boolean, optional): Validate without submitting

#### 13. `meta_check_report_status`

Poll an async report. Meta's `async_status` is mapped to canonical states — `"Job Completed"` → `complete`, `"Job Failed"` → `failed`; the raw string is returned as `rawStatus`.

**Parameters:**

- `reportRunId` (string, required): Report run ID from `meta_submit_report`

#### 14. `meta_download_report`

Download rows from a completed async report (bounded report-view contract).

**Parameters:**

- `reportRunId` (string, required): Report run ID
- `cursor` (string, optional): `nextCursor` from a previous call
- `includeComputedMetrics`, `mode`, `columns`, `maxRows`, `aggregateBy`, `aggregateMetrics` (optional): see the Insights note above

### Bulk Operations

#### 15. `meta_bulk_update_status`

Batch update status for multiple Meta Ads entities.

**Parameters:**

- `entityType` (string, optional): Type of entities to update (informational only, not used in API call)
- `entityIds` (string[], required): Entity IDs to update (max 50)
- `status` (string, required): `ACTIVE`, `PAUSED`, or `ARCHIVED`
- `dry_run` (boolean, optional)

#### 16. `meta_bulk_create_entities`

Batch create multiple entities of the same type.

**Parameters:**

- `entityType` (string, required): Type of entities to create
- `adAccountId` (string, required): Ad Account ID
- `items` (array, required): Array of entity data objects (max 50)
- `dry_run` (boolean, optional)

#### 17. `meta_bulk_update_entities`

Batch update multiple entities with individual data payloads.

**Parameters:**

- `entityType` (string, optional): Type of entities being updated (informational only, not used in API call)
- `items` (array, required): Array of update items (max 50), each with `entityId` and `data`
- `dry_run` (boolean, optional)

### Targeting

#### 18. `meta_search_targeting`

Search for targeting options (interests, behaviors, demographics) by keyword.

**Parameters:**

- `type` (string, required): Search type (`adinterest`, `adinterestsuggestion`, `adgeolocation`, `adlocale`, etc.)
- `query` (string, required): Search keyword
- `limit` (number, optional): Max results per page (1-100, default 25)
- `after` (string, optional): `pagination.nextCursor` from a previous response

#### 19. `meta_get_targeting_options`

Browse available targeting categories for an ad account.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID
- `type` (string, optional): Filter by targeting type (e.g., `interests`, `behaviors`)

### Specialized

#### 20. `meta_duplicate_entity`

Duplicate a campaign, ad set, or ad via `POST /{id}/copies`.

**Parameters:**

- `entityType` (string, required): Type of entity to duplicate (`campaign`, `adSet`, `ad`)
- `entityId` (string, required): ID of the entity to duplicate
- `renameOptions` (object, optional): Object with `prefix` and/or `suffix` for naming
- `statusOption` (string, optional): Status for copy (`ACTIVE`, `PAUSED`, `INHERITED_FROM_SOURCE`; default `PAUSED`)
- `dry_run` (boolean, optional)

#### 21. `meta_get_delivery_estimate`

Get estimated audience size and delivery estimates for a targeting spec.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID
- `targetingSpec` (object, required): Targeting specification (must include `geo_locations` or `custom_audiences`)
- `optimizationGoal` (string, optional): Optimization goal (e.g., `LINK_CLICKS`, `REACH`, `OFFSITE_CONVERSIONS`)

#### 22. `meta_get_ad_preview`

Get preview HTML for an ad in a specific format.

**Parameters:**

- `adId` (string, required): Ad ID to preview
- `adFormat` (string, required): Ad format (e.g., `DESKTOP_FEED_STANDARD`, `MOBILE_FEED_STANDARD`, `INSTAGRAM_STANDARD`)

#### 23. `meta_adjust_bids`

Batch set new bid amounts on ad sets.

**Parameters:**

- `adjustments` (array, required): Bid adjustments (1-50), each with `adSetId` and `bidAmount` (integer, in cents: `100` = $1.00)
- `reason` (string, optional): Reason for the adjustment
- `dry_run` (boolean, optional)

#### 24. `meta_upload_image`

Upload an image to the ad account's image library (`/act_{id}/adimages`). Returns the image hash for creative payloads.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID
- `mediaUrl` or `asset` (exactly one): a publicly accessible image URL, or a media-library asset reference whose bytes are fetched only on a real execute (see [creative asset resolution](../../docs/architecture/creative-asset-resolution.md))
- `name` (string, optional): Name in the media library
- `dry_run` (boolean, optional): Validate without downloading or uploading

#### 25. `meta_upload_video`

Upload a video to `/act_{id}/advideos` and poll until processing completes.

**Parameters:**

- `adAccountId` (string, required): Ad Account ID
- `mediaUrl` or `asset` (exactly one): as for `meta_upload_image`
- `title`, `description` (string, optional): Video metadata
- `dry_run` (boolean, optional): Validate without downloading or uploading

#### 26. `meta_attach_creative`

Attach media uploaded by `meta_upload_image` / `meta_upload_video` to an ad set: one `POST /act_{id}/ads` that creates a **PAUSED** ad with the creative written inline (`object_story_spec` with `link_data` for an image, `video_data` for a video). Effect-class governed write (`meta.attach_creative.v1`).

**Parameters:**

- `adAccountId`, `adSetId`, `name`, `pageId` (string, required)
- `imageHash` or `videoId` (string, exactly one): the upload's handle
- `thumbnailImageHash` or `thumbnailUrl` (video only, exactly one)
- `link` (string, required): destination URL
- `message`, `headline`, `description`, `callToActionType` (string, optional); a video always carries a call to action (default `LEARN_MORE`)
- `dry_run` (boolean, optional): Validate without creating

#### 27. `meta_manage_budget_schedule`

Create or list budget schedules (high-demand periods) on a campaign via `/{campaignId}/budget_schedules`.

**Parameters:**

- `operation` (string, required): `create` or `list`
- `campaignId` (string, required): Campaign ID
- `data` (object, required for create): `budget_value` (integer), `budget_value_type` (`ABSOLUTE` or `MULTIPLIER`), `time_start` and `time_end` (Unix timestamps in seconds)
- `dry_run` (boolean, optional): Validate without creating

#### 28. `meta_list_budget_schedules`

List a campaign's budget schedules (`GET /{campaignId}/budget_schedules`), read-only. It returns id, budget_value, budget_value_type, recurrence_type, time_start and time_end as Meta reports them. A `MULTIPLIER` value is a multiplier, not money. Meta's [reference](https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/high-demand-period) does not state the unit of an `ABSOLUTE` value, so it is not converted. It lists no status field. Meta says budget scheduling needs the `CAN_USE_BUDGET_SCHEDULING_API` account capability; a refusal comes back as a Graph error.

**Parameters:**

- `campaignId` (string, required): Campaign ID
- `limit` (number, optional): 1-100
- `after` (string, optional): Pagination cursor

`limit` and `after` are the Graph API's general paging parameters. Meta's page for this edge documents `paging` in the answer but does not list them.

#### 29. `meta_get_pacing_status`

Client-side pacing calculator (no Meta API call): actual vs expected spend for a flight.

**Parameters:**

- `adAccountId`, `campaignId` (string, required)
- `spendToDate`, `budgetTotal` (number, required): In account currency, both in the same unit
- `flightStartDate`, `flightEndDate` (string, required): `YYYY-MM-DD`
- `currency` (string, optional): Default `USD`

### Validation

#### 30. `meta_validate_entity`

Client-side validation of entity payloads without making API calls.

**Parameters:**

- `entityType` (string, required): Type of entity to validate
- `mode` (string, required): Validation mode (`create` or `update`)
- `data` (object, required): Entity data to validate
- `adAccountId` (string, optional): Required for create mode

### Discovery

#### 31. `meta_search_tools`

Rank this server's tools against a natural-language query.

**Parameters:**

- `query` (string, required): What you want to do
- `limit` (number, optional): Max results (1-50, default 10)

## Supported Entity Types

| Entity Type      | API Object      | Notes                                       |
| ---------------- | --------------- | ------------------------------------------- |
| `campaign`       | Campaign        | Top-level entity under ad account           |
| `adSet`          | Ad Set          | Targeting, budget, schedule, bidding        |
| `ad`             | Ad              | Links ad creative to ad set                 |
| `adCreative`     | Ad Creative     | Creative content (images, videos, copy)     |
| `customAudience` | Custom Audience | Lookalike, website, customer list audiences |

**Entity Hierarchy:** Ad Account > Campaign > Ad Set > Ad (+ Ad Creatives, Custom Audiences)

## MCP Resources

| URI                                   | Content                                                |
| ------------------------------------- | ------------------------------------------------------ |
| `entity-hierarchy://meta`             | Campaign → Ad Set → Ad rules                           |
| `entity-schema://meta/all`            | Field shapes for every entity type                     |
| `entity-schema://meta/{entityType}`   | Field shapes for one entity type                       |
| `entity-examples://meta/all`          | Example payloads for every entity type                 |
| `entity-examples://meta/{entityType}` | Example payloads for one entity type                   |
| `field-rules://meta/{entityType}`     | Required fields, enum suggestions and read-only fields |
| `insights-reference://meta`           | Insights metrics, breakdowns and date presets          |
| `targeting-reference://meta`          | Targeting spec reference                               |
| `tool-examples://meta/all`            | Example calls for each tool                            |
| `server-capabilities://meta`          | Tool groups, discovery flow and where to start         |

## MCP Prompts

`meta_campaign_setup_workflow`, `meta_insights_reporting_workflow`, `meta_targeting_discovery_workflow`, `meta_entity_update_workflow`, `meta_bulk_operations_workflow`, `meta_entity_duplication_workflow`, `meta_creative_upload_workflow`, `meta_troubleshoot_entity`, `meta_tool_schema_exploration`, plus the fleet-wide `cross_platform_campaign_setup` and `cross_platform_performance_comparison`.

## Development

```bash
pnpm install          # Install dependencies
pnpm run dev:http     # Run in development mode (watch)
pnpm run build        # Build
pnpm run start        # Start the built server
pnpm run typecheck    # Type check
pnpm run test         # Run tests
```

## Environment Variables

| Variable                               | Default                            | Purpose                                                                                                                  |
| -------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `META_MCP_PORT`                        | `3005`                             | Server port                                                                                                              |
| `META_MCP_HOST`                        | `127.0.0.1`                        | Server host                                                                                                              |
| `MCP_AUTH_MODE`                        | `meta-bearer`                      | `meta-bearer`, `jwt`, `oauth`, or `none`                                                                                 |
| `MCP_AUTH_SECRET_KEY`                  | —                                  | Required when `MCP_AUTH_MODE=jwt`                                                                                        |
| `META_ACCESS_TOKEN`                    | —                                  | Access token for stdio mode (and for `jwt` / `oauth` / `none` HTTP sessions)                                             |
| `META_APP_ID`, `META_APP_SECRET`       | —                                  | Optional. With `META_ACCESS_TOKEN`, the env-credential adapter exchanges the token for a long-lived one                  |
| `META_API_BASE_URL`                    | `https://graph.facebook.com/v27.0` | Graph API base URL                                                                                                       |
| `META_API_VERSION`                     | —                                  | Graph API version (e.g. `v27.0`), used to build the base URL on `graph.facebook.com` when `META_API_BASE_URL` is not set |
| `META_RATE_LIMIT_PER_MINUTE`           | `20`                               | Rate limit ceiling per process                                                                                           |
| `META_VIDEO_UPLOAD_MAX_BUFFERED_BYTES` | `268435456` (256 MiB)              | Max buffered video upload size                                                                                           |
| `META_VIDEO_UPLOAD_POLL_INTERVAL_MS`   | `15000`                            | Video processing poll interval                                                                                           |
| `META_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS`  | `20`                               | Video processing poll attempts                                                                                           |

`oauth` mode verifies tokens from an external authorization server and is configured with `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI` and `MCP_RESOURCE_URI`; see [OAuth mode](../../docs/architecture/http-transport-security.md#oauth-mode-jwks-verification-246). Shared variables (logging, OTEL, host checks) are in the [environment variables guide](../../docs/guides/ENV-VARIABLES-GUIDE.md).

## Architecture

### Key Components

- **`MetaGraphApiClient`** - HTTP client for the configured Graph API version with form-encoded POST for writes
- **`MetaService`** - CRUD, bulk ops, duplication, delivery estimates, ad previews
- **`MetaInsightsService`** - Insights queries with breakdowns, attribution windows, and time series
- **`MetaTargetingService`** - Targeting search and category browsing
- **`MetaBearerAuthStrategy`** - Bearer token auth via `GET /me` validation
- **`MetaAuthAdapter`** - Token interface for per-session API calls (`MetaAccessTokenAdapter`, or `MetaRefreshTokenAdapter` when app credentials are set)
- **`SessionServiceStore`** - Per-session service instances keyed by session ID

Streamable HTTP via Hono + the MCP SDK's web-standard transport. Health check at `/health`.

### Key Gotchas

- Budget values are in the account currency's **minor unit** (cents for USD, e.g. `1000` = $10.00; the base unit for zero-decimal currencies such as JPY)
- `special_ad_categories` is required on campaign creation even if empty (`[]`)
- Meta's update endpoint returns only `{ success: true }`; `meta_update_entity` re-reads the entity to report its post-write state
- `targeting` on ad sets replaces entirely on update (no merge semantics)
- `ARCHIVED` status is permanent and cannot be reversed
- Insights data may lag up to 48 hours for recent activity
- Video uploads use a buffered proxy path and are intentionally capped below Meta's largest native upload limits
- Graph API version-specific targeting changes (v26/v27) are covered in [CLAUDE.md](CLAUDE.md)

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/meta-ads?utm_source=github&utm_medium=package-readme&utm_campaign=meta-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Meta%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=meta-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
