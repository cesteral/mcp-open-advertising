# @cesteral/gads-mcp

Google Ads MCP Server - Campaign entity management and reporting via Google Ads REST API v26.

## Purpose

Management and reporting server for Google Ads. Provides CRUD on Google Ads campaign entities (campaigns, ad groups, ads, keywords, assets, budgets), bulk mutate, campaign duplication, image and video asset upload, and arbitrary GAQL query execution through the Model Context Protocol.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and Google Ads API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=gads-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Google%20Ads%20MCP)

## Features

- **Per-session authentication** via `SessionServiceStore` pattern
- **OAuth2 refresh token auth** using `X-GAds-*` headers (client ID, client secret, refresh token). No developer token: Google sunset them on 2026-09-09, and API access levels now belong to the Google Cloud project that owns the OAuth client
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class
- **MCP protocol** with Streamable HTTP (Hono) and stdio transports
- **Structured output** with `outputSchema` on all tools
- **GAQL query support** for flexible read operations
- **Dry-run previews**: every write tool takes `dry_run` and returns the planned change without sending it

## MCP Tools

21 tools.

### Read Tools

#### 1. `gads_gaql_search`

Execute arbitrary GAQL queries against the Google Ads API.

**Parameters:**

- `customerId` (string): Google Ads customer ID (no dashes)
- `query` (string): GAQL query string
- `pageToken` (string, optional): Cursor for the next upstream page (different from `offset` which slices the in-memory buffer)
- `mode`, `columns`, `maxRows` (optional): Bounded report-view params — `mode` is `"summary"` (default — headers + counts + 10-row preview) or `"rows"` (paginated rows page); `columns` projects to selected columns; `maxRows` caps page size (default 10/50; hard cap 200). `offset` is not supported here — paginate via `pageToken`.

#### 2. `gads_list_accounts`

List all Google Ads customer accounts accessible to the authenticated user.

**Parameters:** None

#### 3. `gads_get_entity`

Get a single Google Ads entity by type and ID.

**Parameters:**

- `entityType` (string): Type of entity to retrieve
- `customerId` (string): Google Ads customer ID
- `entityId` (string): The entity ID

#### 4. `gads_list_entities`

List entities with optional GAQL filters and pagination.

**Parameters:**

- `entityType` (string): Type of entities to list
- `customerId` (string): Google Ads customer ID
- `filters` (object, optional): GAQL filter conditions
- `pageSize` (number, optional): Results per page (default 100, max 10000)
- `pageToken` (string, optional): Pagination token
- `orderBy` (string, optional): GAQL ORDER BY clause

#### 5. `gads_get_insights`

Get performance insights for Google Ads entities using preset parameters. Convenience wrapper around GAQL.

**Parameters:**

- `customerId` (string): Google Ads customer ID
- `entityType` (string): Entity type (`campaign`, `adGroup`, `ad`, `keyword`)
- `entityId` (string, optional): Filter to a specific entity
- `dateRange` (string): Date range preset (`TODAY`, `YESTERDAY`, `LAST_7_DAYS`, `LAST_30_DAYS`, `THIS_MONTH`, `LAST_MONTH`, `LAST_90_DAYS`), or instead:
- `startDate` / `endDate` (string): Custom date range (YYYY-MM-DD), both required together
- `metrics` (string[], optional): Custom metrics (defaults to impressions, clicks, cost_micros, conversions, ctr, average_cpc)
- `includeComputedMetrics` (boolean, optional): Add derived CPA, ROAS, CPM (default false)
- `mode`, `columns`, `offset`, `maxRows` (optional): Bounded report-view params — `mode` is `"summary"` (default) or `"rows"`; `columns` projects to selected columns; `offset` paginates; `maxRows` caps page size (default 10/50; hard cap 200).

**Returns:**

- Rows with the entity and its parents: ad group rows also carry `campaign` (id, name); ad and keyword rows also `adGroup` and `campaign` (id, name).
- `metricContext`: the account's `currency` and `timezone` and the resolved `dateRange`. An absent field is unknown (with no rows, currency is absent, and so are the time zone and preset dates except for `LAST_90_DAYS`).
- A warning when the account does not use conversion tracking and a conversion metric was requested: 0 conversions (and CPA/ROAS) is then not a measured zero.

Presets are evaluated in the account's time zone, and `LAST_N_DAYS` excludes today. GAQL has no `LAST_90_DAYS` literal, so for that preset the tool reads `customer.time_zone` once per session and sends `BETWEEN` dates; if the zone cannot be read it fails and asks for `startDate` / `endDate`.

#### 6. `gads_list_change_events`

Change history of one account (GAQL `change_event`), newest first: time, resource, operation, client type, user email, changed fields, and their old and new values. Google's limits: the last 30 days only, up to 3 minutes delay, and Google Ads Editor changes are not included. `userEmail` is personal data.

**Parameters:**

- `customerId` (string): Google Ads customer ID
- `startDate`, `endDate` (string, optional): `YYYY-MM-DD` in the account's time zone, both days included. The default is the 7 days ending on `endDate` (fewer near the 30-day limit), and `endDate` defaults to today
- `campaignId` (string, optional): Only events naming this campaign; shared budget changes may not
- `resourceTypes` (string[], optional): `ChangeEventResourceType` values
- `maxResults` (number, optional): Default 50, max 10000; `limitReached` says there may be more

#### 7. `gads_get_ad_preview`

Preview information for an ad (type, final URLs, resource name).

**Parameters:** `customerId`, `adId`

#### 8. `gads_get_pacing_status`

Client-side pacing calculation from budget, spend and flight dates you supply (no API call).

### Write Tools

#### 9. `gads_create_entity`

Create a new Google Ads entity via the :mutate API.

**Parameters:**

- `entityType` (string): Type of entity to create
- `customerId` (string): Google Ads customer ID
- `data` (object): Entity data fields

#### 10. `gads_update_entity`

Update an existing entity with updateMask discipline.

**Parameters:**

- `entityType` (string): Type of entity to update
- `customerId` (string): Google Ads customer ID
- `entityId` (string): The entity ID
- `data` (object): Fields to update
- `updateMask` (string): Comma-separated list of fields to update

#### 11. `gads_remove_entity`

Remove an entity via the :mutate API (sets status to REMOVED).

**Parameters:**

- `entityType` (string): Type of entity to remove
- `customerId` (string): Google Ads customer ID
- `entityId` (string): The entity ID

#### 12. `gads_bulk_mutate`

Execute multiple create/update/remove operations in a single API call.

**Parameters:**

- `entityType` (string): Type of entities to mutate
- `customerId` (string): Google Ads customer ID
- `operations` (array): Array of mutate operation objects
- `partialFailure` (boolean, optional): Allow partial success (default: false)

#### 13. `gads_bulk_update_status`

Batch update statuses for multiple entities.

**Parameters:**

- `entityType` (string): Type of entities to update
- `customerId` (string): Google Ads customer ID
- `entityIds` (string[]): Entity IDs to update (max 100)
- `status` (string): `ENABLED`, `PAUSED`, or `REMOVED`

#### 14. `gads_adjust_bids`

Batch adjust ad group bids with safe read-modify-write pattern.

**Parameters:**

- `customerId` (string): Google Ads customer ID
- `adjustments` (array): Array of bid adjustments (max 50), each with `adGroupId` and optional `cpcBidMicros`/`cpmBidMicros`
- `reason` (string, optional): Reason for the bid adjustment (for audit trail)

#### 15. `gads_bulk_create_entities`

Create up to 50 entities of one type in a single API call.

**Parameters:** `entityType`, `customerId`, `items` (array)

#### 16. `gads_duplicate_entity`

Copy a campaign (GAQL read + create; there is no native copy). The copy is always created `PAUSED`; adjustments the copy needed are listed in `copyAdjustments`.

**Parameters:** `entityType` (`campaign`), `customerId`, `entityId`, `options` (optional overrides such as a new name or `endDateTime`)

#### 17. `gads_upload_image`

Create an image asset from a public URL or a media-library asset.

**Parameters:** `customerId`, `name`, and exactly one of `mediaUrl` or `asset` (a media-library asset reference whose bytes are fetched only on a real execute; see [creative asset resolution](../../docs/architecture/creative-asset-resolution.md))

#### 18. `gads_upload_video`

Create a video asset from a YouTube video ID.

**Parameters:** `customerId`, `name`, `youtubeVideoId`

#### 19. `gads_attach_creative`

Create one `PAUSED` image ad in an ad group from an image asset uploaded with `gads_upload_image`. The image must be one of Google's [uploaded display ad sizes](https://support.google.com/google-ads/answer/1722096) (e.g. 300x250); `dry_run` asks Google with `validateOnly: true`, so a wrong size shows up there.

**Parameters:** `customerId`, `adGroupId`, `name`, `imageAssetResourceName`, `finalUrl`

Every write tool also takes `dry_run` (default `false`).

### Validate Tools

#### 20. `gads_validate_entity`

Dry-run validate an entity payload via the Google Ads API with `validateOnly: true`.

**Parameters:**

- `entityType` (string): Type of entity to validate
- `customerId` (string): Google Ads customer ID
- `mode` (string): `create` or `update`
- `data` (object): Entity data to validate
- `entityId` (string, optional): Required for update mode
- `updateMask` (string, optional): Required for update mode

### Discovery

#### 21. `gads_search_tools`

Search this server's tools by keyword (`query`).

## MCP Resources and Prompts

| Resource URI                                                        | Contents                          |
| ------------------------------------------------------------------- | --------------------------------- |
| `entity-hierarchy://gads`                                           | Entity relationships              |
| `entity-schema://gads/all`, `entity-schema://gads/{entityType}`     | Entity field schemas              |
| `entity-examples://gads/all`, `entity-examples://gads/{entityType}` | Example payloads                  |
| `gaql-reference://gads`                                             | GAQL syntax, resources and fields |
| `insights-reference://gads`                                         | Metrics, segments and date ranges |
| `tool-examples://gads/all`                                          | Example arguments for every tool  |
| `server-capabilities://gads`                                        | What this server supports         |

Prompts: `gads_campaign_setup_workflow`, `gads_tool_schema_exploration`, `gads_troubleshoot_entity`, `gads_gaql_reporting_workflow`, `gads_bulk_operations_workflow`, `gads_entity_update_workflow`, `gads_entity_duplication_workflow`, `gads_targeting_discovery_workflow`, `gads_creative_upload_workflow`, plus the fleet-wide `cross_platform_performance_comparison` and `cross_platform_campaign_setup`.

## Supported Entity Types

| Entity Type      | GAQL Resource        | Mutate Endpoint          | Notes                                     |
| ---------------- | -------------------- | ------------------------ | ----------------------------------------- |
| `campaign`       | `campaign`           | `campaigns:mutate`       | Requires campaignBudget reference         |
| `adGroup`        | `ad_group`           | `adGroups:mutate`        | Requires campaign reference               |
| `ad`             | `ad_group_ad`        | `adGroupAds:mutate`      | Composite ID: `{adGroupId}~{adId}`        |
| `keyword`        | `ad_group_criterion` | `adGroupCriteria:mutate` | Composite ID: `{adGroupId}~{criterionId}` |
| `campaignBudget` | `campaign_budget`    | `campaignBudgets:mutate` | Create before campaign                    |
| `asset`          | `asset`              | `assets:mutate`          | Reusable text/image/sitelink/callout      |

**Entity Hierarchy:** Customer > Campaign Budget > Campaign > Ad Group > Ad / Keyword

## Authentication Modes

| Mode                     | Header                        | Description                                       |
| ------------------------ | ----------------------------- | ------------------------------------------------- |
| `gads-headers` (default) | `X-GAds-*`                    | Google Ads credentials via request headers        |
| `jwt`                    | `Authorization: Bearer <JWT>` | HS256 shared-secret JWT (`MCP_AUTH_SECRET_KEY`)   |
| `oauth`                  | `Authorization: Bearer <JWT>` | Access token from an external OAuth server (JWKS) |
| `none`                   | —                             | No authentication (development only)              |

`gads-headers` reads `X-GAds-Client-Id`, `X-GAds-Client-Secret`, `X-GAds-Refresh-Token` and, optionally, `X-GAds-Login-Customer-Id`. In `jwt`, `oauth`, `none` and stdio mode the server uses the `GADS_*` environment credentials below.

### Google Ads API access level

The server sends no developer token. Google sunset developer tokens on 2026-09-09: the API ignores the header and will reject it in a future major version ([Developer token](https://developers.google.com/google-ads/api/docs/api-policy/developer-token)). The [access level](https://developers.google.com/google-ads/api/docs/api-policy/access-levels) now belongs to the Google Cloud project that owns the OAuth client. A new project has Test access, which reaches test accounts only; a call to a production account then fails with `AuthorizationError.CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`. Apply for Explorer, Basic or Standard access on the [Google Ads API overview](https://console.cloud.google.com/google/ads-apis/overview) page in the Cloud Console.

## Development

```bash
# Install dependencies
pnpm install

# Run in development mode
pnpm run dev:http

# Build
pnpm run build

# Start production server
pnpm run start

# Type check
pnpm run typecheck

# Run tests
pnpm run test
```

## Environment Variables

- `GADS_MCP_PORT`: Server port (default: 3004)
- `GADS_MCP_HOST`: Server host (default: `127.0.0.1`, or `0.0.0.0` when `NODE_ENV=production`; `MCP_HTTP_HOST` overrides)
- `GADS_API_BASE_URL`: API base URL (default: `https://googleads.googleapis.com/v26`)
- `GADS_RATE_LIMIT_PER_MINUTE`: Requests per minute, per process (default: 10)
- `GADS_CLIENT_ID`: OAuth2 client ID (required for stdio mode)
- `GADS_CLIENT_SECRET`: OAuth2 client secret (required for stdio mode)
- `GADS_REFRESH_TOKEN`: OAuth2 refresh token (required for stdio mode)
- `GADS_LOGIN_CUSTOMER_ID`: Manager account ID (optional, for stdio mode)
- `MCP_AUTH_MODE`: Authentication mode - `gads-headers` (default), `jwt`, `oauth`, or `none`
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`

## Architecture

### Key Components

- **`GAdsHttpClient`** - HTTP client for Google Ads API v26 with retry logic and error parsing
- **`GAdsService`** - GAQL queries, account listing, and generic CRUD via :mutate API
- **`GAdsRefreshTokenAuthAdapter`** - OAuth2 token caching with mutex for concurrent requests
- **`GAdsHeadersAuthStrategy`** - Reads credentials from request headers
- **`SessionServiceStore`** - Per-session service instances

### Key Gotchas

- `customerId` must be numeric with no dashes (e.g., `1234567890` not `123-456-7890`)
- Budget amounts are in **micros** (e.g., `1000000` = $1.00)
- `campaignBudget` must be created before the campaign that references it
- `REMOVED` status is permanent — equivalent to delete
- `gads_validate_entity` calls the real API with `validateOnly: true` (not client-side only)
- Composite IDs for ads: `{adGroupId}~{adId}`, for keywords: `{adGroupId}~{criterionId}`
- `googleAds:search` never sends `pageSize` (v26 rejects it with `PAGE_SIZE_NOT_SUPPORTED`); results are bounded client-side and paged with `pageToken`

### Transport

- **Streamable HTTP**: MCP protocol via Hono + the MCP SDK's web-standard transport at `/mcp`
- **Health check**: `/health` endpoint

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/google-ads?utm_source=github&utm_medium=package-readme&utm_campaign=gads-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Google%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=gads-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
