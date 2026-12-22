# @cesteral/amazon-dsp-mcp

Amazon DSP MCP Server - campaign management, reporting, commitments and forecasts through the Amazon Ads API.

## Purpose

Management and reporting server for Amazon DSP. Provides CRUD on orders, line items, creatives, targets and creative associations, bulk operations, async DSP reporting, video upload to the Creative Asset Library, and Ads API v1 commitments and campaign forecasts. Designed for AI agents to manage Amazon DSP campaigns programmatically through the Model Context Protocol.

## MCP Tools

30 tools: 29 Amazon DSP tools plus the generated `amazon_dsp_search_tools` discovery tool.

### Core CRUD

| Tool                          | Description                                                       |
| ----------------------------- | ----------------------------------------------------------------- |
| `amazon_dsp_list_advertisers` | List the advertiser accounts the credentials can access           |
| `amazon_dsp_list_profiles`    | List the Amazon Ads profiles (profile ID, marketplace, account)   |
| `amazon_dsp_list_entities`    | List entities with filters and `nextToken` pagination             |
| `amazon_dsp_get_entity`       | Get a single entity by ID                                         |
| `amazon_dsp_create_entity`    | Create an entity (orders and line items are created `PAUSED`)     |
| `amazon_dsp_update_entity`    | Update an entity (only the fields sent change)                    |
| `amazon_dsp_delete_entity`    | Remove entities (see the table below for what each type supports) |
| `amazon_dsp_validate_entity`  | Validate a payload locally against the Unified spec (no API call) |
| `amazon_dsp_duplicate_entity` | Copy an entity by reading it and creating a new one               |

### Reporting

All three tools that return report data use the shared bounded report-view contract described under [Reporting](#reporting).

| Tool                               | Description                                                 |
| ---------------------------------- | ----------------------------------------------------------- |
| `amazon_dsp_get_report`            | Submit a DSP report, poll until complete, return the data   |
| `amazon_dsp_get_report_breakdowns` | As `amazon_dsp_get_report`, with extra breakdown dimensions |
| `amazon_dsp_submit_report`         | Submit a DSP report without waiting                         |
| `amazon_dsp_check_report_status`   | Single status check for a submitted report                  |
| `amazon_dsp_download_report`       | Download and parse a completed report                       |

### Bulk Operations and Bids

| Tool                              | Description                                      |
| --------------------------------- | ------------------------------------------------ |
| `amazon_dsp_bulk_create_entities` | Batch create entities of one type (up to 50)     |
| `amazon_dsp_bulk_update_entities` | Batch update entities of one type (up to 50)     |
| `amazon_dsp_bulk_update_status`   | Batch set `ENABLED` / `PAUSED` (up to 20)        |
| `amazon_dsp_adjust_bids`          | Read-modify-write line item base bids (up to 50) |

### Commitments and Forecasts (Ads API v1)

| Tool                               | Description                                              |
| ---------------------------------- | -------------------------------------------------------- |
| `amazon_dsp_list_commitments`      | List committed-spend agreements (`nextToken` pagination) |
| `amazon_dsp_get_commitment`        | Get one commitment by ID                                 |
| `amazon_dsp_get_commitments`       | Batch-fetch commitments by ID (multi-status response)    |
| `amazon_dsp_create_commitment`     | Create a commitment                                      |
| `amazon_dsp_update_commitment`     | Update a commitment (only the fields sent change)        |
| `amazon_dsp_get_commitment_spend`  | Spend accrual and projection for one commitment          |
| `amazon_dsp_get_campaign_forecast` | Campaign forecast for one DSP campaign                   |

### Creatives, Preview and Discovery

| Tool                           | Description                                                    |
| ------------------------------ | -------------------------------------------------------------- |
| `amazon_dsp_upload_video`      | Upload a video to the Creative Asset Library                   |
| `amazon_dsp_get_ad_preview`    | Read an ad's creative definition (`POST /adsApi/v1/query/ads`) |
| `amazon_dsp_get_pacing_status` | Client-side pacing calculator (no API call)                    |
| `amazon_dsp_search_tools`      | Search this server's tools by keyword                          |

## Current Scope

Entity management runs on the Amazon Ads **Unified API** (`POST /adsApi/v1/{create,update,query,delete}/{resource}`, #234), per Amazon's machine-readable Unified DSP spec and DSP migration guide ([amzn/ads-advanced-tools-docs](https://github.com/amzn/ads-advanced-tools-docs) @ `e25aace0`, `unified-campaign-management-migration-skills/api-specs/unified-api-dsp.json` and `skills/unified-dsp-cm-migration`). Campaign and ad-group reads and writes have been exercised against Amazon (create, update, bulk, status, bids, duplicate); ads, targets and ad associations have not been written. Per-tool status is in [`verification.json`](verification.json) and [docs/verification-status.md](../../docs/verification-status.md).

The entity tools keep the pre-Unified entity-type names (`entityType` accepts exactly these values — `campaign` / `adGroup` are **not** accepted); each maps onto one Unified resource:

| `entityType`          | Unified resource | ID field          | get | create | update | remove                                  |
| --------------------- | ---------------- | ----------------- | --- | ------ | ------ | --------------------------------------- |
| `order`               | `campaigns`      | `campaignId`      | ✅  | ✅     | ✅     | — (no delete or archive; pause instead) |
| `lineItem`            | `adGroups`       | `adGroupId`       | ✅  | ✅     | ✅     | — (no delete or archive; pause instead) |
| `creative`            | `ads`            | `adId`            | ✅  | ✅     | ✅     | — (no delete or archive)                |
| `target`              | `targets`        | `targetId`        | —   | ✅     | —      | ✅ `delete/targets`                     |
| `creativeAssociation` | `adAssociations` | `adAssociationId` | ✅  | ✅     | ✅     | ✅ `delete/adAssociations`              |

- Every entity tool takes `accountId` — the DSP advertiser ID (a `dspAdvertiserId` from an account's `alternateIds` in `amazon_dsp_list_advertisers`), sent as the `Amazon-Ads-AccountId` header. The advertiser is no longer a body field.
- Payloads use Unified field names (`flights[]`, `budgets[]`, `optimizations`, `bid.baseBid`, `targetDetails`, `adType` + `creative`, …). `adProduct: "AMAZON_DSP"` is added for you. A few legacy names are mapped mechanically: `orderId` → `campaignId`, `lineItemId` → `adGroupId`, `creativeId` → `adId`, `country` → `countries[]`, a DAILY/LIFETIME `budget` → `budgets[]`; other legacy fields (`bidding`, order `startDateTime`, `creativeType`, `expression`, …) are refused with the Unified field to use.
- Orders and line items can only be **created PAUSED** (the only create state Amazon accepts for DSP campaigns and ad groups); enable them with `amazon_dsp_bulk_update_status`.
- `state` on update is `ENABLED` or `PAUSED` only — the Unified API has no ARCHIVED update state. Orders, line items and creatives (ads) cannot be deleted or archived (the Unified spec has no delete for them, and Amazon no longer routes the legacy `/dsp/*` entity paths): pause them instead, and delete a creative association to take a creative out of a line item.
- A line-item (ad group) create needs `advertisedProductCategoryIds` (ids from `amazon_dsp_list_product_categories`) and a LIFETIME budget, although the spec marks both optional; a create without them is refused before anything is sent.
- Targets have no Unified read-by-ID and no update: list them with `filters.adGroupId`, delete and recreate to change them.
- Lists paginate with `nextToken`.
- `amazon_dsp_list_profiles` calls `GET /v2/profiles` with `Amazon-Advertising-API-ClientId` and no scope header, so it works before a profile is chosen. It lists the region of `AMAZON_DSP_API_BASE_URL` only, and not DSP advertiser accounts. It has not yet run against Amazon.
- `amazon_dsp_list_advertisers` and the session-validation call use `POST /adsApi/v1/query/advertiserAccounts` (Amazon deprecated `GET /dsp/advertisers`: HTTP 404 from July 2027). It lists global accounts by default; `isGlobalAccount: false` lists non-global ones. The `accountId` the other tools take is a `dspAdvertiserId` from an account's `alternateIds`, not the `advertiserAccountId`. `amazon_dsp_get_ad_preview` (`GET /dsp/creatives/{id}/preview`) stays on a legacy endpoint: the Unified DSP spec has no equivalent.

Commitments, commitment spend and campaign forecasts use the same Unified API family (`/adsApi/v1/*`).

## Reporting

DSP reporting uses DSP reports v3, scoped by the DSP advertiser ID in the URL path (per Amazon's Postman collection, Reporting / DSP report):

- Submit: `POST /accounts/{accountId}/dsp/reports` with `Accept: application/vnd.dspcreatereports.v3+json`
- Poll: `GET /accounts/{accountId}/dsp/reports/{reportId}` with `Accept: application/vnd.dspgetreports.v3+json`
- Body: `{ startDate: "YYYY-MM-DD", endDate: "YYYY-MM-DD", type, dimensions: [...], metrics: [...] }`
- Status values: `IN_PROGRESS`, `SUCCESS`, `FAILURE`; on `SUCCESS` the status response carries a presigned S3 `location`

`accountId` is the DSP advertiser ID (a `dspAdvertiserId` from an account's `alternateIds` in `amazon_dsp_list_advertisers`), not the profile ID. The reporting tools (`amazon_dsp_submit_report`, `amazon_dsp_check_report_status`, `amazon_dsp_get_report`, `amazon_dsp_get_report_breakdowns`) all take it as an input.

Downloaded reports are handled as raw JSON, with CSV-style fallback parsing for defensive compatibility.

The `amazon_dsp_get_report`, `amazon_dsp_get_report_breakdowns`, and `amazon_dsp_download_report` tools all return data using the shared bounded report-view contract: `mode` (`"summary"` default — headers + counts + 10-row preview, or `"rows"` for a paginated rows page), `columns` (project to selected columns), `offset` (zero-based pagination), and `maxRows` (page size; default 10 for summary, 50 for rows; hard cap 200).

## Auth And Headers

All upstream requests carry `Authorization: Bearer <access token>`. The rest depends on the API family:

- **Unified API** (`/adsApi/v1/*` — entities, commitments, forecasts): `Amazon-Ads-ClientId` (spec `ClientIdHeader`) and, on every entity operation and the forecast, `Amazon-Ads-AccountId: <DSP advertiser id>` (spec `AccountIdHeader`). No `Amazon-Advertising-API-Scope`: the spec declares none and the DSP migration guide lists it as "Not used" (Amazon's generic Unified Postman collection does still send it). The exception is the commitment and commitment-spend paths, which Amazon refuses with 400 "profile ID required" without it, so those also send the profile scope header.
- **Legacy** (`/dsp/*`, `/assets/*`, DSP reporting): `Amazon-Advertising-API-Scope: <profile id>` and `Amazon-Advertising-API-ClientId`.

In HTTP mode a session opened without `Amazon-Advertising-API-Scope` is account-unbound: only `amazon_dsp_list_advertisers` and `amazon_dsp_search_tools` run, and every other tool is refused with `account_not_selected` until a new session names a profile.

The MCP server does not inject profile IDs into request bodies — scope is conveyed through Amazon's required headers.

### Auth flows

Amazon access tokens expire after **60 minutes** (hard limit, per [Amazon Ads API docs](https://advertising.amazon.com/API/docs/en-us/guides/get-started/retrieve-access-token)). Refresh-token lifetime depends on when consent was granted (per [Amazon's refresh-token guide](https://advertising.amazon.com/API/docs/en-us/guides/account-management/authorization/refresh-tokens)):

- **Consent granted before 2026-07-30**: the refresh token does not expire unless revoked.
- **Consent granted on/after 2026-07-30** (scopes `advertising::campaign_management`, `advertising::audiences`): the refresh token expires **365 days** after issuance. The advertiser must re-authorize the app annually; refresh calls with an expired token fail with `invalid_grant`, which this server surfaces as `Unauthorized` (HTTP 401 in HTTP mode) with a re-authorization hint.
- Additionally, an app that makes no successful API call for **2 years** has its access revoked.

The server supports two flows:

**Flow A — LwA refresh-token (recommended).** Provide `AMAZON_DSP_APP_ID` + `AMAZON_DSP_APP_SECRET` + `AMAZON_DSP_REFRESH_TOKEN` + `AMAZON_DSP_PROFILE_ID`. The adapter mints access tokens via `POST https://api.amazon.com/auth/o2/token` and auto-refreshes them before the 60-minute expiry. In HTTP mode, pass these as `X-AmazonDsp-App-Id` / `-App-Secret` / `-Refresh-Token` headers plus `Amazon-Advertising-API-Scope`.

**Flow B — static access token (CI / short sessions).** Provide `AMAZON_DSP_ACCESS_TOKEN` + `AMAZON_DSP_PROFILE_ID` + `AMAZON_DSP_CLIENT_ID` (the LwA client ID — without it no client-ID header is sent and Amazon rejects the calls). Server starts returning 401 after 60 minutes — re-mint manually. In HTTP mode, send `Authorization: Bearer …` plus `Amazon-Advertising-API-ClientId` and `Amazon-Advertising-API-Scope`.

Stdio prefers Flow A when its three env vars are set, falling back to Flow B.

### Producing a refresh token

The fastest path is Amazon's [Postman collection](https://github.com/amzn/ads-advanced-tools-docs) — its auth scripts walk through the OAuth grant flow, exchange the auth code, and store the resulting refresh token in environment variables. Alternatively follow steps 1–2 of the [official getting-started guide](https://advertising.amazon.com/API/docs/en-us/guides/get-started/overview) with `curl`.

### Tracking the 365-day refresh-token lifetime

For the env-configured token (Flow A), set `AMAZON_DSP_REFRESH_TOKEN_ISSUED_AT` to the ISO date the token was issued (i.e. when the advertiser granted consent). The server then:

- logs a warning at startup once the token is older than `AMAZON_DSP_REFRESH_TOKEN_WARN_AGE_DAYS` (default **335**, a 30-day runway), and an error once past 365 days;
- exposes `refreshTokenAgeDays` / `refreshTokenDaysUntilExpiry` / `refreshTokenStatus` (`ok` | `reauthorization-needed-soon` | `expired`) on `/health`, so alerting can page before expiry.

Tracking is opt-in and only covers the env token — in HTTP mode each session supplies its own refresh token via headers, and its age is the caller's to track. When a refresh does fail with `invalid_grant`, re-run the authorization grant (see "Producing a refresh token" above), update `AMAZON_DSP_REFRESH_TOKEN` (and `_ISSUED_AT`) in your secret store, and restart the server.

## Notes

- An `order` is a Unified DSP campaign; a `lineItem` is a Unified DSP ad group; a `creative` is a Unified DSP ad.
- Writes answer a 207 multi-status; an `error[]` entry is surfaced as a tool error with Amazon's `code` and `fieldLocation`.
- Bulk tools send one Unified request per item (the Unified batch limits are 5 campaigns / 20 ad groups / 10 ads / 1000 targets / 20 ad associations per request; native batching is not used yet).
- Guidance, Quick Actions, and the Unified-only DSP APIs (geo locations, location indexes, deals) are not implemented in this package.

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

### Server Configuration

- `AMAZON_DSP_MCP_PORT`: Server port (default: 3012)
- `AMAZON_DSP_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `amazon-dsp-bearer` (default), `jwt`, `oauth`, or `none` (see [HTTP transport security](../../docs/architecture/http-transport-security.md) for `oauth`)
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`

### Stdio Mode Credentials

- `AMAZON_DSP_PROFILE_ID`: Advertising profile ID (required)
- `AMAZON_DSP_APP_ID`, `AMAZON_DSP_APP_SECRET`, `AMAZON_DSP_REFRESH_TOKEN`: LwA refresh-token flow (Flow A, preferred)
- `AMAZON_DSP_ACCESS_TOKEN`, `AMAZON_DSP_CLIENT_ID`: static access token and LwA client ID (Flow B)
- `AMAZON_DSP_REFRESH_TOKEN_ISSUED_AT`: ISO date the refresh token was issued (opt-in age tracking)
- `AMAZON_DSP_REFRESH_TOKEN_WARN_AGE_DAYS`: Age at which to warn (default: 335)

### Advanced Configuration

- `AMAZON_DSP_API_BASE_URL`: API base URL (default: `https://advertising-api.amazon.com`)
- `AMAZON_DSP_RATE_LIMIT_PER_MINUTE`: Rate limit per minute (default: 10)
- `AMAZON_DSP_REPORT_POLL_INTERVAL_MS`: Report poll interval in ms (default: 2000)
- `AMAZON_DSP_REPORT_MAX_POLL_ATTEMPTS`: Max report poll attempts (default: 30)

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions, and this package's [CLAUDE.md](CLAUDE.md) for platform notes. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/amazon-dsp?utm_source=github&utm_medium=package-readme&utm_campaign=amazon-dsp-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Amazon%20DSP%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=amazon-dsp-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
