# @cesteral/cm360-mcp

**Campaign Manager 360 MCP Server** -- Ad serving, trafficking, and Floodlight conversion management via CM360 API v5.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](../../LICENSE.md)

---

## Overview

`cm360-mcp` is a Model Context Protocol (MCP) server that enables AI agents to manage Campaign Manager 360 campaigns, placements, ads, creatives, Floodlight activities, and generate delivery reports -- all via MCP tools.

CM360 complements the existing Google stack in this monorepo:

- **dbm-mcp** -- DV360 reporting (Bid Manager API v2)
- **dv360-mcp** -- DV360 campaign management (DV360 API v4)
- **cm360-mcp** -- Ad serving & trafficking (CM360 API v5)

**API**: Campaign Manager 360 API v5 (`https://dfareporting.googleapis.com/dfareporting/v5`)
**Auth**: Google OAuth2 via `GoogleAuthAdapter` (same pattern as dbm-mcp/dv360-mcp)
**Port**: 3008

---

## Quick Start

### Prerequisites

- Node.js >= 26
- pnpm >= 10
- Google Cloud service account with CM360 API access (scopes: `dfareporting` for reporting, `dfatrafficking` for entity CRUD), or, in stdio mode, your own Google login ([OAuth user setup](./docs/OAUTH_USER_SETUP.md))

### 1. Install & Build

```bash
# From monorepo root
pnpm install
pnpm run build

# Or build just cm360-mcp
cd packages/cm360-mcp && pnpm run build
```

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env` with your credentials:

```env
# Choose one:
CM360_SERVICE_ACCOUNT_FILE=/path/to/service-account.json
# or
CM360_SERVICE_ACCOUNT_JSON=<base64-encoded-json>
# or, stdio only, your own Google user (all three, and no service account):
# CM360_CLIENT_ID=
# CM360_CLIENT_SECRET=
# CM360_REFRESH_TOKEN=

# Auth mode (use 'none' for local dev)
MCP_AUTH_MODE=none
```

### 3. Run

```bash
# Via dev script (from monorepo root)
./scripts/dev-server.sh cm360-mcp

# Or directly
cd packages/cm360-mcp && pnpm run dev:http
```

### 4. Verify

```bash
# Health check
curl http://localhost:3008/health

# MCP ping
curl -X POST http://localhost:3008/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"ping","id":1}'

# List tools
curl -X POST http://localhost:3008/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'
```

---

## Authentication

### HTTP Mode (Streamable HTTP Transport)

Four auth modes, configured via `MCP_AUTH_MODE`:

| Mode             | Header                                             | Use Case                                          |
| ---------------- | -------------------------------------------------- | ------------------------------------------------- |
| `google-headers` | `X-Cesteral-Google-Auth-Type` + credential headers | Production (per-session Google creds)             |
| `jwt`            | `Authorization: Bearer <jwt>`                      | HS256 shared-secret JWT, service-to-service       |
| `oauth`          | `Authorization: Bearer <token>`                    | Access token from an external OAuth server (JWKS) |
| `none`           | _(no auth)_                                        | Local development                                 |

**Google Headers mode** -- clients pass Google OAuth2 credentials via HTTP headers on each session:

- `X-Cesteral-Google-Auth-Type`: `service_account` or `oauth2`
- `X-Cesteral-Google-Credentials`: base64-encoded service account JSON (for SA)
- `X-Cesteral-Google-Client-Id` / `X-Cesteral-Google-Client-Secret` / `X-Cesteral-Google-Refresh-Token` (for OAuth2)

### Stdio Mode (Claude Desktop)

Set credentials via environment variables:

```env
CM360_SERVICE_ACCOUNT_FILE=/path/to/service-account.json
# or
CM360_SERVICE_ACCOUNT_JSON=<base64-encoded-json>
```

To run as your own Google user instead, set `CM360_CLIENT_ID`, `CM360_CLIENT_SECRET` and `CM360_REFRESH_TOKEN` (all three, and no service account); see [OAUTH_USER_SETUP.md](./docs/OAUTH_USER_SETUP.md).

---

## Entity Types

CM360 entities managed by this server:

| Entity Type               | API Collection           | Supports Delete | Notes                     |
| ------------------------- | ------------------------ | --------------- | ------------------------- |
| `campaign`                | campaigns                | No              | Archive via status update |
| `placement`               | placements               | No              |                           |
| `ad`                      | ads                      | No              |                           |
| `creative`                | creatives                | No              |                           |
| `site`                    | sites                    | No              |                           |
| `advertiser`              | advertisers              | No              |                           |
| `floodlightActivity`      | floodlightActivities     | Yes             | Conversion tracking       |
| `floodlightConfiguration` | floodlightConfigurations | No              | Floodlight setup          |

All API paths follow: `GET/POST/PUT/DELETE /userprofiles/{profileId}/{collection}[/{id}]`, plus `PATCH /userprofiles/{profileId}/{collection}?id={id}` for partial updates

---

## MCP Tools Reference (22 Tools)

### Bootstrap

| Tool                       | Description                         | Key Parameters |
| -------------------------- | ----------------------------------- | -------------- |
| `cm360_list_user_profiles` | List accessible CM360 user profiles | _(none)_       |

> Call this first to discover your `profileId` -- required for all other operations.

### Core CRUD

| Tool                    | Description                                            | Key Parameters                                                     |
| ----------------------- | ------------------------------------------------------ | ------------------------------------------------------------------ |
| `cm360_list_entities`   | List entities with filters/pagination                  | `profileId`, `entityType`, `filters?`, `pageToken?`, `maxResults?` |
| `cm360_get_entity`      | Get a single entity by ID                              | `profileId`, `entityType`, `entityId`                              |
| `cm360_create_entity`   | Create any supported entity                            | `profileId`, `entityType`, `data`                                  |
| `cm360_update_entity`   | Update entity (PATCH semantics -- send changed fields) | `profileId`, `entityType`, `entityId`, `data`                      |
| `cm360_delete_entity`   | Delete entity (floodlightActivity only)                | `profileId`, `entityType`, `entityId`                              |
| `cm360_validate_entity` | Dry-run validate payload (no API call)                 | `entityType`, `mode`, `data`                                       |

**CM360 update pattern**: `cm360_update_entity` and `cm360_bulk_update_entities` call CM360's `PATCH ?id=` endpoint (v5 `{collection}.patch`), so send only the fields you want to change -- omitted fields keep their current values, nested objects are merged, and arrays are replaced whole. Preview change shows the merged result before the write (technically, the `dry_run: true` parameter). Only `cm360_bulk_update_status` uses the full-replacement `PUT`, and it GETs each entity first and sends the whole object back.

### Reporting

CM360 reports are asynchronous. Two workflows available:

**Blocking (simple):**

1. `cm360_get_report` -- creates, runs, and polls until complete (30-120s)

**Non-blocking (for long reports):**

1. `cm360_submit_report` -- creates and runs, returns immediately
2. `cm360_check_report_status` -- poll until `REPORT_AVAILABLE`
3. `cm360_download_report` -- fetch and parse results

| Tool                        | Description                    | Key Parameters                                                                                           |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `cm360_get_report`          | Create + run + poll (blocking) | `profileId`, `name`, `type`, `criteria?`                                                                 |
| `cm360_submit_report`       | Create + run (non-blocking)    | `profileId`, `name`, `type`, `criteria?`                                                                 |
| `cm360_check_report_status` | Single status check            | `profileId`, `reportId`, `fileId`                                                                        |
| `cm360_download_report`     | Download and parse CSV results | `downloadUrl`, `mode?`, `columns?`, `offset?`, `maxRows?` (bounded report-view; `maxRows` capped at 200) |

**Report types**: `STANDARD`, `REACH`, `PATH_TO_CONVERSION`, `CROSS_MEDIA_REACH`, `FLOODLIGHT`

**Report statuses**: `PROCESSING` -> `REPORT_AVAILABLE` | `FAILED` | `CANCELLED`

### Bulk Operations

No native batch API: bulk tools make one call per item (two per entity for status changes), paced by the per-user rate limit. A batch that cannot clear the limit within the 2-minute queue budget is refused before anything is sent, with `itemsThatFit` and `retryAfterMs`. At the default 5/min, that is 15 creates/updates or 7 status changes. Preview change checks a batch first (technically, the `dry_run` parameter).

| Tool                         | Description                      | Key Parameters                                     |
| ---------------------------- | -------------------------------- | -------------------------------------------------- |
| `cm360_bulk_update_status`   | Batch status updates (up to 50)  | `profileId`, `entityType`, `entityIds[]`, `status` |
| `cm360_bulk_create_entities` | Batch entity creation (up to 50) | `profileId`, `entityType`, `items[]`               |
| `cm360_bulk_update_entities` | Batch entity updates (up to 50)  | `profileId`, `entityType`, `items[]`               |

### Specialized

| Tool                           | Description                                        | Key Parameters               |
| ------------------------------ | -------------------------------------------------- | ---------------------------- |
| `cm360_get_ad_preview`         | Get ad details and click-through configuration     | `profileId`, `adId`          |
| `cm360_list_targeting_options` | Browse targeting options (browsers, OS, geo, etc.) | `profileId`, `targetingType` |
| `cm360_get_pacing_status`      | Client-side pacing calculator (no API call)        | budget, spend, flight dates  |
| `cm360_search_tools`           | Search this server's tools                         | `query`                      |

**Targeting types**: `browsers`, `connectionTypes`, `contentCategories`, `countries`, `languages`, `metros`, `mobileCarriers`, `operatingSystemVersions`, `operatingSystems`, `platformTypes`, `postalCodes`, `regions`, `cities`. Only `contentCategories` paginates and only `cities` takes filters (`countryDartIds`, `dartIds`, `namePrefix`, `regionDartIds`); the rest take `profileId` alone and return the whole list.

### Scheduling and breakdowns

| Tool                           | Description                                                         | Key Parameters                                     |
| ------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------- |
| `cm360_get_report_breakdowns`  | `cm360_get_report` with extra breakdown dimensions (blocking)       | `profileId`, `name`, `type`, `breakdownDimensions` |
| `cm360_create_report_schedule` | Create a report with a recurring schedule                           | `profileId`, `name`, `type`, `schedule`            |
| `cm360_list_report_schedules`  | One page of the account's reports, filtered to the scheduled ones   | `profileId`, `maxResults?`, `pageToken?`           |
| `cm360_delete_report_schedule` | Delete a scheduled report (the whole report, not only its schedule) | `profileId`, `reportId`                            |

---

## MCP Resources and Prompts

| Resource URI                                                          | Contents                             |
| --------------------------------------------------------------------- | ------------------------------------ |
| `entity-hierarchy://cm360`                                            | Entity relationships                 |
| `entity-schema://cm360/all`, `entity-schema://cm360/{entityType}`     | Entity field schemas                 |
| `entity-examples://cm360/all`, `entity-examples://cm360/{entityType}` | Example payloads                     |
| `reporting-reference://cm360`                                         | Report types, dimensions and metrics |
| `targeting-reference://cm360`                                         | Targeting types                      |
| `tool-examples://cm360/all`                                           | Example arguments for every tool     |
| `server-capabilities://cm360`                                         | What this server supports            |

Prompts: `cm360_campaign_setup_workflow`, `cm360_reporting_workflow`, `cm360_troubleshoot_entity`, `cm360_tool_schema_exploration`, `cm360_bulk_operations_workflow`, `cm360_entity_update_workflow`, `cm360_targeting_discovery_workflow`, `cm360_floodlight_workflow`, plus the fleet-wide `cross_platform_performance_comparison` and `cross_platform_campaign_setup`.

---

## Example Workflows

### Discover Profiles and List Campaigns

```
1. cm360_list_user_profiles
   -> profileId: "123456"

2. cm360_list_entities
   -> profileId: "123456", entityType: "campaign", maxResults: 50

3. cm360_list_entities
   -> profileId: "123456", entityType: "placement",
      filters: { campaignIds: "789012" }
```

### Generate a Delivery Report

```
1. cm360_get_report
   -> profileId: "123456"
      name: "Campaign Delivery - Last 7 Days"
      type: "STANDARD"
      criteria: {
        dateRange: { relativeDateRange: "LAST_7_DAYS" },
        dimensions: [{ name: "campaign" }, { name: "date" }],
        metricNames: ["impressions", "clicks", "totalConversions", "mediaCost"]
      }

2. cm360_download_report
   -> downloadUrl: "<url from step 1>"
      mode: "rows"
      maxRows: 100   # 200 hard cap; use offset for pagination
```

### Set Up Floodlight Tracking

```
1. cm360_list_entities
   -> profileId: "123456", entityType: "floodlightConfiguration",
      filters: { advertiserId: "789" }

2. cm360_create_entity
   -> profileId: "123456", entityType: "floodlightActivity"
      data: {
        name: "Purchase Confirmation",
        floodlightConfigurationId: "456",
        floodlightActivityGroupId: "111",
        countingMethod: "STANDARD_COUNTING"
      }
```

### Archive Campaigns in Bulk

```
1. cm360_bulk_update_status
   -> profileId: "123456", entityType: "campaign",
      entityIds: ["111", "222", "333"], status: "ARCHIVED"
```

---

## Configuration Reference

### Environment Variables

| Variable                                                          | Required | Default                                               | Description                                                                  |
| ----------------------------------------------------------------- | -------- | ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| `CM360_MCP_PORT`                                                  | No       | `3008`                                                | HTTP server port                                                             |
| `CM360_MCP_HOST`                                                  | No       | `127.0.0.1` (`0.0.0.0` when `NODE_ENV=production`)    | HTTP bind address (`MCP_HTTP_HOST` overrides)                                |
| `MCP_AUTH_MODE`                                                   | No       | `google-headers`                                      | `google-headers`, `jwt`, `oauth`, `none`                                     |
| `MCP_AUTH_SECRET_KEY`                                             | If jwt   | --                                                    | JWT signing secret                                                           |
| `CM360_API_BASE_URL`                                              | No       | `https://dfareporting.googleapis.com/dfareporting/v5` | CM360 API base URL                                                           |
| `CM360_RATE_LIMIT_PER_MINUTE`                                     | No       | `5`                                                   | API rate limit (requests/min per user)                                       |
| `CM360_SERVICE_ACCOUNT_FILE`                                      | Stdio    | --                                                    | Path to service account JSON                                                 |
| `CM360_SERVICE_ACCOUNT_JSON`                                      | Stdio    | --                                                    | Base64-encoded service account JSON                                          |
| `CM360_CLIENT_ID` / `CM360_CLIENT_SECRET` / `CM360_REFRESH_TOKEN` | Stdio    | --                                                    | OAuth2 user refresh token, instead of a service account (all three, or none) |
| `MCP_STATEFUL_SESSION_TIMEOUT_MS`                                 | No       | `3600000`                                             | Session timeout (ms)                                                         |
| `MCP_ALLOWED_ORIGINS`                                             | No       | --                                                    | Allowed `Origin` values (comma-separated)                                    |
| `MCP_ALLOWED_HOSTS`                                               | No       | --                                                    | Allowed `Host` values (DNS-rebinding guard)                                  |
| `OTEL_ENABLED`                                                    | No       | `false`                                               | Enable OpenTelemetry                                                         |
| `OTEL_SERVICE_NAME`                                               | No       | `cm360-mcp`                                           | OTEL service name                                                            |
| `LOG_LEVEL`                                                       | No       | `info`                                                | Log level                                                                    |

### Rate Limiting

The server enforces a per-user rate limit (`CM360_RATE_LIMIT_PER_MINUTE`, default 5 requests/minute), keyed by the authenticated credential and shared across all of that user's profiles and by reporting and trafficking calls alike, so a running report's status polls count against the same budget as bulk writes. Over-limit calls queue for up to 2 minutes rather than fail. 429 responses are retried with exponential backoff, and a `Retry-After` longer than the retry budget is surfaced as `retryAfterMs` instead of being re-sent early.

CM360's own quota could not be confirmed from a primary source. Search results give 60 queries/min per user and 50,000/day per project; see `cm360.rate_limit_default` in `platform-facts.json` before raising the default.

---

## Architecture

```
packages/cm360-mcp/
├── src/
│   ├── index.ts                          # Entry point (bootstrap)
│   ├── config/
│   │   └── index.ts                      # Zod-validated config from env
│   ├── generated/
│   │   └── types.ts                      # Types generated from the dfareporting v5 schema
│   ├── services/
│   │   ├── session-services.ts           # Per-session service store
│   │   └── cm360/
│   │       ├── cm360-http-client.ts      # Authenticated HTTP client (retry, backoff)
│   │       ├── cm360-service.ts          # CRUD operations
│   │       └── cm360-reporting-service.ts # Async report workflow
│   ├── mcp-server/
│   │   ├── server.ts                     # McpServer setup + tool registration
│   │   ├── transports/
│   │   │   └── streamable-http-transport.ts  # Hono + MCP SDK web-standard transport
│   │   ├── tools/
│   │   │   ├── index.ts                  # Barrel export
│   │   │   ├── utils/
│   │   │   │   ├── entity-mapping.ts     # Entity type -> API collection mapping
│   │   │   │   ├── report-config.ts      # Report criteria / schedule validation
│   │   │   │   ├── dry-run.ts, capture-snapshot.ts, bulk-capacity.ts
│   │   │   │   └── resolve-session.ts    # Session service resolution
│   │   │   └── definitions/
│   │   │       ├── index.ts              # allTools array (21 tools + cm360_search_tools)
│   │   │       └── *.tool.ts             # One file per tool
│   │   ├── prompts/                      # 8 workflow prompts + the shared cross-platform ones
│   │   └── resources/                    # Entity, reporting and targeting references
│   └── utils/
│       └── platform.ts                   # Rate limiter + OTEL span helper
├── .env.example
├── package.json
└── tsconfig.json
```

---

## Claude Desktop Configuration

### Stdio (Local)

```json
{
  "mcpServers": {
    "cesteral-cm360": {
      "command": "node",
      "args": ["packages/cm360-mcp/dist/index.js"],
      "env": {
        "CM360_SERVICE_ACCOUNT_FILE": "/path/to/service-account.json"
      }
    }
  }
}
```

### HTTP (Self-hosted)

Point the client at `https://<your-host>/mcp` and send the credentials your `MCP_AUTH_MODE` expects (the `X-Cesteral-Google-*` headers above, or a Bearer token in `jwt` / `oauth` mode). Per-client examples are in the [client config reference](../../docs/guides/client-config-reference.md).

---

## Development

```bash
# Build
pnpm run build

# Type check
pnpm run typecheck

# Run tests
pnpm run test

# Dev mode (auto-reload)
pnpm run dev:http

# Lint
pnpm run lint
```

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/campaign-manager-360?utm_source=github&utm_medium=package-readme&utm_campaign=cm360-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Campaign%20Manager%20360%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=cm360-mcp)

## License

[Apache License 2.0](../../LICENSE.md)
