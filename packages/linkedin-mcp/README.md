# @cesteral/linkedin-mcp

LinkedIn Ads MCP server: entity CRUD, analytics, targeting discovery, bulk operations, delivery forecasts, audience counts, ad previews and media uploads through the versioned LinkedIn Marketing API (`/rest/`, `LinkedIn-Version: 202610`). Default port 3006.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and LinkedIn Marketing API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=linkedin-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20LinkedIn%20Ads%20MCP)

## Features

- **Per-session Bearer token auth** via `LinkedInBearerAuthStrategy` (validates tokens against LinkedIn API)
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via the shared `RateLimiter` (10 tokens/min by default; a write draws 3)
- **Dry runs**: every write tool takes `dry_run: true` to preview the change without calling LinkedIn
- **Structured logging** via Pino
- **MCP Resources** and **MCP Prompts** (listed below) for entity schemas, examples, analytics and targeting reference, and multi-step workflows

## MCP Tools

23 tools: 22 business tools plus `linkedin_search_tools`.

### Core CRUD

#### 1. `linkedin_list_entities`

List LinkedIn entities. Ad accounts, campaign groups, campaigns and creatives page with a cursor: pass the previous response's `pagination.nextCursor` as `pageToken`. Conversion rules come back in one response.

**Parameters:**

- `entityType` (string, required): Type of entity to list
- `adAccountUrn` (string, required except for `adAccount`): Ad Account URN to scope results
- `pageToken` (string, optional): The previous page's `pagination.nextCursor` (not for `conversionRule`)
- `count` (number, optional): Page size (default 25; max 1000, creatives 100)

#### 2. `linkedin_get_entity`

Get a single LinkedIn entity by URN.

**Parameters:**

- `entityType` (string, required): Type of entity to retrieve
- `entityUrn` (string, required): The entity URN (e.g., `urn:li:sponsoredCampaign:123`)
- `adAccountUrn` (string, required except for `adAccount`): The ad account that owns the entity; LinkedIn addresses every other entity under its account

#### 3. `linkedin_create_entity`

Create a new LinkedIn entity.

**Parameters:**

- `entityType` (string, required): Type of entity to create
- `adAccountUrn` (string, required for `creative`): The ad account to create in; for other types `data.account` names it, and the two must agree when both are given
- `data` (object, required): Entity fields as key-value pairs. A creative is `{ campaign, content: { reference: <share/ugcPost URN> }, name?, intendedStatus? }` on LinkedIn's Creatives API

#### 4. `linkedin_update_entity`

Update an existing LinkedIn entity (PATCH via Rest.li partial update).

**Parameters:**

- `entityType` (string, required): Type of entity to update
- `entityUrn` (string, required): The entity URN to update
- `adAccountUrn` (string, required except for `adAccount`): The ad account that owns the entity; LinkedIn addresses every other entity under its account
- `data` (object, required): Fields to update as key-value pairs. A creative's status field is `intendedStatus`

#### 5. `linkedin_delete_entity`

Delete a LinkedIn entity. LinkedIn deletes only DRAFT entities this way (a creative also while its campaign is DRAFT); delete anything else by setting its status to `PENDING_DELETION` with `linkedin_update_entity`. Conversion rules cannot be deleted.

**Parameters:**

- `entityType` (string, required): Type of entity to delete (any type but `conversionRule`)
- `entityUrn` (string, required): The entity URN to delete
- `adAccountUrn` (string, required except for `adAccount`): The ad account that owns the entity; LinkedIn addresses every other entity under its account

### Account

#### 6. `linkedin_list_ad_accounts`

List ad accounts accessible to the authenticated user (`GET /rest/adAccounts?q=search`, cursor paging).

**Parameters:**

- `pageToken` (string, optional): The previous page's `pagination.nextCursor`
- `count` (number, optional): Number of accounts per page (default 25, max 1000)

### Analytics

#### 7. `linkedin_get_analytics`

Get delivery metrics for LinkedIn Ads entities via `/rest/adAnalytics` (Rest.li 2.0 query syntax).

**Parameters:**

- `adAccountUrn` (string, required): Ad Account URN
- `datePreset` (enum, optional): `TODAY`, `YESTERDAY`, `LAST_7_DAYS`, `LAST_14_DAYS`, `LAST_30_DAYS`, `THIS_MONTH`, `LAST_MONTH` or `LAST_90_DAYS`. Use this or `startDate` + `endDate`
- `startDate` / `endDate` (string, YYYY-MM-DD): Required when `datePreset` is not given
- `metrics` (string[], optional): LinkedIn metric names (e.g., `impressions`, `clicks`, `costInUsd`). At most 20 fields: `dateRange` and `pivotValues` are added so each row says what it belongs to and count toward the limit, so pass at most 18. There is no `conversions`, `reach`, `frequency` or CTR field (use `externalWebsiteConversions`, `approximateMemberReach`, `videoStarts`; set `includeComputedMetrics` for rates)
- `pivot` (enum, optional): Pivot dimension (default `CAMPAIGN`; e.g. `CREATIVE`). The geo pivots are `MEMBER_COUNTRY_V2` / `MEMBER_REGION_V2`
- `timeGranularity` (enum, optional): `DAILY` (default), `MONTHLY`, `YEARLY` or `ALL`
- `includeComputedMetrics` (boolean, optional): Append CTR, CPC, CPM, CPA and ROAS
- `mode`, `columns`, `offset`, `maxRows`, `aggregateBy`, `aggregateMetrics` (optional): Shape the returned rows

LinkedIn does not paginate this endpoint and returns at most 15,000 rows; a warning is added when that many come back.

#### 8. `linkedin_get_analytics_breakdowns`

Get delivery metrics broken down by dimension (geo, device, member demographics, etc.).

**Parameters:**

- `adAccountUrn` (string, required): Ad Account URN
- `datePreset` (enum, optional): Same presets as `linkedin_get_analytics`. Use this or `startDate` + `endDate`
- `startDate` / `endDate` (string, YYYY-MM-DD): Required when `datePreset` is not given
- `pivots` (enum[], required): Breakdown dimensions (e.g., `['MEMBER_COMPANY_SIZE', 'MEMBER_INDUSTRY']`). One independent query per pivot, so results are not cross-tabulated
- `metrics` (string[], optional): Metrics to return (at most 18, as for `linkedin_get_analytics`)
- `includeComputedMetrics` (boolean, optional): Append computed rates

### Bulk Operations

#### 9. `linkedin_bulk_update_status`

Batch update status for multiple LinkedIn Ads entities.

**Parameters:**

- `entityType` (string, required): Type of entities to update
- `entityUrns` (string[], required): Entity URNs to update (max 50)
- `adAccountUrn` (string, required except for `adAccount`): The one ad account all the entities belong to
- `status` (string, required): `ACTIVE`, `PAUSED`, `DRAFT`, `ARCHIVED` or `CANCELED` (sent as `intendedStatus` for creatives)

#### 10. `linkedin_bulk_create_entities`

Batch create multiple entities of the same type.

**Parameters:**

- `entityType` (string, required): Type of entities to create
- `adAccountUrn` (string, required for `creative`): The one ad account every item is created in
- `items` (array, required): Array of entity data objects (max 50)

#### 11. `linkedin_bulk_update_entities`

Batch update multiple entities with individual data payloads.

**Parameters:**

- `entityType` (string, required): Type of entities being updated
- `adAccountUrn` (string, required except for `adAccount`): The one ad account all the entities belong to
- `items` (array, required): Array of update items (max 50), each with `entityUrn` and `data`

#### 12. `linkedin_adjust_bids`

Batch set campaign bid amounts (`unitCost`), one partial update per campaign.

**Parameters:**

- `adAccountUrn` (string, required): The ad account that owns every campaign in `adjustments`
- `adjustments` (array, required): Bid adjustments (max 50), each with `campaignUrn`, `amount` (decimal string) and `currencyCode`
- `reason` (string, optional): Why the bids are changing

### Targeting

#### 13. `linkedin_search_targeting`

Get the values inside a targeting facet (the URNs for `targetingCriteria`) from LinkedIn's `adTargetingEntities` API. The finder is chosen from the arguments.

**Parameters:**

- `facet` (string): Facet name (e.g. `industries`, `seniorities`, `locations`) or its `urn:li:adTargetingFacet:` URN. Required unless `urns` is given
- `query` (string, optional): Search within the facet (typeahead)
- `entities` (array, optional): Value URNs to find similar values for
- `urns` (array, optional): Value URNs to resolve to names (takes no facet)
- `entityType` (string, optional): Restrict a search or similar-entities request to one entity type
- `locale` (object, optional): `{ language, country }`, e.g. `{ "language": "en", "country": "US" }`
- `limit` (number, optional): Most values returned (default 100). LinkedIn documents no paging, so this cuts the response

A facet LinkedIn lists as search-only (`locations`, `schools`, `employers*`, `groups`) cannot be browsed; browse-only facets (`seniorities`, `genders`, `ageRanges`, …) cannot be searched.

#### 14. `linkedin_get_targeting_options`

List the targeting facets (names, URNs, entity types, supported finders). Takes no parameters: LinkedIn's facet list does not depend on the ad account.

### Specialized

#### 15. `linkedin_duplicate_entity`

Duplicate a campaign group, campaign, creative or conversion rule (read, then create a DRAFT copy in the same ad account; a creative's copy has `intendedStatus: DRAFT`). Ad accounts cannot be duplicated.

**Parameters:**

- `entityType` (string, required): `campaignGroup`, `campaign`, `creative` or `conversionRule`
- `entityUrn` (string, required): URN of the entity to duplicate
- `adAccountUrn` (string, required): The ad account that owns the source
- `newName` (string, optional): Name for the copy (defaults to `Copy of {name}`)

#### 16. `linkedin_get_delivery_forecast`

Forecast impressions, clicks, spend and related metrics for a campaign setup (`GET /rest/adSupplyForecasts`). It does not return an audience size; use `linkedin_get_audience_count` for that.

**Parameters:**

- `adAccountUrn` (string, required): Ad Account URN
- `campaignType` (string, required): `SPONSORED_UPDATES`, `SPONSORED_INMAILS` or `DYNAMIC`
- `startTime`, `endTime` (ISO 8601 strings, required): Forecast range; the start must be in the future
- `targetingCriteria` (object, required): Targeting criteria specification
- `dailyBudget` / `totalBudget` (`{ amount, currencyCode }`): one is required; `amount` is a decimal string in major units
- `competingBid`, `optimizationTarget`, `campaign`, `creativeType`, `objectiveType`, `enableAudienceNetwork`, `enableAudienceExpansion`, `connectedTelevisionOnly`, `targetCost`, `costCap` (optional)

#### 17. `linkedin_get_audience_count`

Count the members matching a targeting criteria (`GET /rest/audienceCounts`). Returns `active` and `total`; LinkedIn reports `total` as 0 below 300 members.

**Parameters:**

- `targetingCriteria` (object, required): Targeting criteria specification

#### 18. `linkedin_get_ad_preview`

Preview an existing creative (`GET /rest/adPreviews`). Each preview is an `<iframe>` valid for about 3 hours.

**Parameters:**

- `creativeUrn` (string, required): Creative URN to preview
- `adAccountUrn` (string, required): The ad account the creative belongs to

### Media

#### 19. `linkedin_upload_image` / 20. `linkedin_upload_video`

Upload an image or video from a public URL to LinkedIn's Images or Videos API and return its `urn:li:image:…` / `urn:li:video:…`. A creative cannot reference the asset directly: it goes in a post's `content.media.id` (Posts API, not wrapped here), and the creative is created from the post.

**Parameters:**

- `ownerUrn` (string, required): The owning organization (`urn:li:organization:…`) or person (`urn:li:person:…`), **not** the ad account
- `mediaUrl` (string, required): Publicly accessible URL of the file

### Validation and Pacing

#### 21. `linkedin_validate_entity`

Client-side validation of entity payloads without making API calls.

**Parameters:**

- `entityType` (string, required): Type of entity to validate
- `mode` (string, required): Validation mode (`create` or `update`)
- `data` (object, required): Entity data to validate

#### 22. `linkedin_get_pacing_status`

Client-side pacing calculation from spend, budget and flight dates you pass in (no API call). Get spend from `linkedin_get_analytics` and budget and flight dates from `linkedin_get_entity` first.

**Parameters:**

- `accountId` (string, required): Numeric part of the sponsored account URN
- `campaignId` (string, required): Numeric part of the sponsored campaign URN
- `spendToDate`, `budgetTotal` (number, required): In account currency
- `flightStartDate`, `flightEndDate` (string, required): YYYY-MM-DD
- `currency` (string, optional): Default `USD`

### Discovery

#### 23. `linkedin_search_tools`

Rank this server's tools against a natural-language `query` (optional `limit`, default 10, max 50).

## Supported Entity Types

| Entity Type      | API Object      | Notes                                                      |
| ---------------- | --------------- | ---------------------------------------------------------- |
| `adAccount`      | Ad Account      | Top-level advertising account                              |
| `campaignGroup`  | Campaign Group  | Groups campaigns for budget and scheduling                 |
| `campaign`       | Campaign        | Targeting, bidding, budget, objective                      |
| `creative`       | Creative        | Ad creative content (sponsored content, message ads, etc.) |
| `conversionRule` | Conversion Rule | Conversion tracking rules for attribution                  |

**Entity Hierarchy:** Ad Account > Campaign Group > Campaign > Creative (+ Conversion Rules)

## MCP Resources

| URI                                                                         | Content                                   |
| --------------------------------------------------------------------------- | ----------------------------------------- |
| `entity-hierarchy://linkedin`                                               | Entity hierarchy and parent/child rules   |
| `entity-schema://linkedin/{entityType}`, `entity-schema://linkedin/all`     | Field schemas per entity type             |
| `entity-examples://linkedin/{entityType}`, `entity-examples://linkedin/all` | Example payloads per entity type          |
| `analytics-reference://linkedin`                                            | Analytics metrics and pivots              |
| `targeting-reference://linkedin`                                            | Targeting facets and value URN namespaces |
| `tool-examples://linkedin/all`                                              | Example calls for every tool              |
| `server-capabilities://linkedin`                                            | Server capabilities summary               |

## MCP Prompts

- `linkedin_campaign_setup_workflow`
- `linkedin_analytics_reporting_workflow`
- `linkedin_bulk_operations_workflow`
- `linkedin_entity_update_workflow`
- `linkedin_entity_duplication_workflow`
- `linkedin_targeting_discovery_workflow`
- `linkedin_creative_upload_workflow`
- `linkedin_troubleshoot_entity`
- `linkedin_tool_schema_exploration`
- `cross_platform_campaign_setup`, `cross_platform_performance_comparison` (shared across the fleet)

## Verification Status

**Not verified against a live LinkedIn account.** No tool on this server has
been exercised against the live API. Each endpoint is recorded in
`platform-facts.json`: `verified` where it was read from LinkedIn's own
documentation, `unverified` where it was not.

The `/v2/` → `/rest/` migration is done in code (#210), and nothing calls `/v2/`: every entity's list,
create, get, update and delete (creatives on the Creatives API), analytics,
targeting (facets and entities), delivery forecasts, audience counts and ad
previews use the versioned `/rest/` surface, every search finder pages with
a cursor (`pageSize`/`pageToken`), and the image/video uploads use the Images
and Videos APIs (`/rest/images`, `/rest/videos`). Sessions are validated with
`GET /rest/adAccountUsers?q=authenticatedUser`, which needs only `r_ads`. Targeting, forecast, audience-count and preview calls follow LinkedIn's
documentation (read 2026-10-01).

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
```

## Environment Variables

- `LINKEDIN_MCP_PORT`: Server port (default: 3006)
- `LINKEDIN_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `linkedin-bearer` (default; the LinkedIn token in `Authorization: Bearer`), `jwt`, `oauth`, or `none`
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`
- `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`: Required when `MCP_AUTH_MODE=oauth` (token issuer, its JWKS, and this server's resource URI as the token audience)
- `LINKEDIN_API_BASE_URL`: LinkedIn API base URL (default: `https://api.linkedin.com`)
- `LINKEDIN_API_VERSION`: API version header override, `YYYYMM` (default: the pin in `src/config/api-version.ts`, currently `202610`)
- `LINKEDIN_RATE_LIMIT_PER_MINUTE`: Rate limit ceiling per process (default: 10)
- `LINKEDIN_ACCESS_TOKEN`: Access token for stdio mode (also used in `jwt` / `oauth` / `none` HTTP modes when no refresh-token credentials are set)
- `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REFRESH_TOKEN`: Refresh-token flow for `jwt` / `oauth` / `none` HTTP modes; preferred over `LINKEDIN_ACCESS_TOKEN` when all three are set

## Architecture

### Key Components

- **`LinkedInHttpClient`** - HTTP client for the LinkedIn Marketing API with versioned headers and Rest.li 2.0 query encoding
- **`LinkedInService`** - CRUD, bulk ops, duplication, targeting, audience counts, delivery forecasts, ad previews
- **`LinkedInReportingService`** - Analytics queries with breakdowns and pivots
- **`LinkedInBearerAuthStrategy`** - Bearer token auth via LinkedIn API validation
- **`LinkedInAccessTokenAdapter`** / **`LinkedInRefreshTokenAdapter`** - Implementations of the `LinkedInAuthAdapter` interface (static token, or refresh-token exchange)
- **`SessionServiceStore`** - Per-session service instances

### Key Gotchas

- Entity identifiers use **URN format** (e.g., `urn:li:sponsoredCampaign:123`)
- `LinkedIn-Version` (pinned to `202610`) and `X-Restli-Protocol-Version: 2.0.0` headers are **required on all API requests** and injected automatically
- Updates use **Rest.li partial update format** via `X-Restli-Method: PARTIAL_UPDATE`
- Budget values are `CurrencyAmount` objects with `currencyCode` and `amount` (amount is a decimal string in major units, e.g. `"100.00"`)
- `ARCHIVED` is reversible; only DRAFT entities can be deleted, anything else goes to `PENDING_DELETION`
- Get, update, delete, duplicate, the bulk updates and bid adjustments take the owning `adAccountUrn`
- Uploads: images are `initializeUpload` + one PUT; videos are `initializeUpload` (with the file size), one PUT per part (ETags collected), then `finalizeUpload`. The owner is an organization or person, never the ad account

### Transport

Streamable HTTP via Hono + the MCP SDK's web-standard transport, or stdio. Health check at `/health`.

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/linkedin-ads?utm_source=github&utm_medium=package-readme&utm_campaign=linkedin-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20LinkedIn%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=linkedin-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
