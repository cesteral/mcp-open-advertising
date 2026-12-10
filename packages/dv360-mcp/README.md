# @cesteral/dv360-mcp

DV360 MCP Server - Campaign entity management and configuration for Google Display & Video 360.

## Purpose

Management server for DV360 campaign entities: CRUD, bulk operations, assigned targeting, custom bidding, creative upload, previews and duplication for campaigns, insertion orders, line items, creatives and other DV360 entities via the Display & Video 360 API v4. Reporting is in `@cesteral/dbm-mcp`.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and DV360 API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=dv360-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20DV360%20MCP)

## Features

- **Schema-driven**: TypeScript types and Zod schemas generated from Google's DV360 v4 Discovery document
- **Dynamic entity system**: 12 DV360 entity types behind generic entity tools, with full schemas served as MCP resources
- **Dry-run previews**: every write tool takes `dry_run` and returns the planned change without sending it
- **Streamable HTTP and stdio transports**, OpenTelemetry, structured logging, per-advertiser rate limiting

## MCP Tools

27 tools.

### Entity Management (CRUD)

| Tool                     | Description                                                      |
| ------------------------ | ---------------------------------------------------------------- |
| `dv360_list_entities`    | List entities of any type with filters and pagination            |
| `dv360_get_entity`       | Get a specific entity by ID                                      |
| `dv360_create_entity`    | Create a new entity                                              |
| `dv360_update_entity`    | Update an entity; `updateMask` lists the fields to change        |
| `dv360_delete_entity`    | Delete an entity (a hard delete on most types)                   |
| `dv360_duplicate_entity` | Copy a line item or insertion order; the copy is never left live |

### Batch Operations

| Tool                          | Description                               |
| ----------------------------- | ----------------------------------------- |
| `dv360_adjust_line_item_bids` | Batch adjust bids for multiple line items |
| `dv360_bulk_update_status`    | Batch update status for multiple entities |
| `dv360_bulk_create_entities`  | Batch create DV360 entities               |
| `dv360_bulk_update_entities`  | Batch update DV360 entities               |

### Custom Bidding Algorithms

| Tool                                    | Description                          |
| --------------------------------------- | ------------------------------------ |
| `dv360_create_custom_bidding_algorithm` | Create a custom bidding algorithm    |
| `dv360_manage_custom_bidding_script`    | Upload/manage custom bidding scripts |
| `dv360_manage_custom_bidding_rules`     | Manage custom bidding rules          |
| `dv360_list_custom_bidding_algorithms`  | List custom bidding algorithms       |

### Targeting

| Tool                              | Description                              |
| --------------------------------- | ---------------------------------------- |
| `dv360_list_assigned_targeting`   | List assigned targeting options          |
| `dv360_get_assigned_targeting`    | Get a specific assigned targeting option |
| `dv360_create_assigned_targeting` | Assign a targeting option                |
| `dv360_delete_assigned_targeting` | Remove an assigned targeting option      |
| `dv360_validate_targeting_config` | Validate a targeting configuration       |

### Creatives

| Tool                    | Description                                                               |
| ----------------------- | ------------------------------------------------------------------------- |
| `dv360_upload_image`    | Upload an image asset to an advertiser from a URL                         |
| `dv360_upload_video`    | Upload a video asset to an advertiser from a URL                          |
| `dv360_attach_creative` | Create a hosted creative from an uploaded asset and add it to a line item |
| `dv360_get_ad_preview`  | Details for previewing a creative (DV360 exposes no preview URL)          |

### Validation, Pacing and Discovery

| Tool                          | Description                                                          |
| ----------------------------- | -------------------------------------------------------------------- |
| `dv360_validate_entity`       | Client-side schema validation (no API call)                          |
| `dv360_get_delivery_estimate` | A line item's delivery settings and assigned targeting, for planning |
| `dv360_get_pacing_status`     | Campaign pacing from budget, spend and flight dates you supply       |
| `dv360_search_tools`          | Search this server's tools                                           |

## MCP Resources and Prompts

Tool input schemas are deliberately simplified (the full entity union is over 1 MB); fetch the detail on demand:

| Resource URI                               | Contents                                          |
| ------------------------------------------ | ------------------------------------------------- |
| `entity-schema://dv360/{type}`             | Full JSON schema for the entity                   |
| `entity-fields://dv360/{type}`             | Required and optional fields                      |
| `entity-examples://dv360/{type}`           | Curated payloads with correct `updateMask` values |
| `targeting-types://dv360`                  | The supported targeting types                     |
| `targeting-schema://dv360/{targetingType}` | Schema for an assigned-targeting type             |
| `server-capabilities://dv360`              | What this server supports                         |

Prompts: `dv360_full_campaign_setup_workflow`, `dv360_troubleshoot_underdelivery`, `dv360_budget_reallocation_workflow`, `dv360_entity_update_execution_workflow`, `dv360_tool_schema_exploration`, `dv360_targeting_management_workflow`, `dv360_bulk_operations_workflow`, `dv360_entity_activation_workflow`, `dv360_custom_bidding_workflow`, `dv360_entity_duplication_workflow`, `dv360_creative_upload_workflow`, plus the fleet-wide `cross_platform_performance_comparison` and `cross_platform_campaign_setup`.

## Key Gotchas

- Campaigns cannot be in DRAFT status (must be ACTIVE or PAUSED)
- Insertion orders and line items can only be created in DRAFT (v4 Discovery `entityStatus`); activate them with an update afterwards
- `updateMask` is required on every update; only the fields it lists are changed
- `dv360_delete_entity` is a hard delete on most entity types, and line items must be archived first. Archiving (`ENTITY_STATUS_ARCHIVED`) cannot be undone either
- `inventorySource` / `inventorySourceGroup` list calls need `partnerId` or `advertiserId`
- Rate limiting is per advertiser (`DV360_RATE_LIMIT_PER_MINUTE`, default 6 req/min), and per partner for calls that name only a partner (e.g. partner-owned custom bidding). Over-limit calls queue for up to 2 minutes, and bulk batches that cannot clear the limit in that time are refused up front
- Entity creation requires parent IDs in a specific hierarchy

## Supported Entity Types

`partner`, `advertiser`, `campaign`, `insertionOrder`, `lineItem`, `adGroup`, `adGroupAd`, `creative`, `customBiddingAlgorithm`, `inventorySource`, `inventorySourceGroup`, `locationList`.

## Authentication Modes

| Mode                       | Header                        | Description                                       |
| -------------------------- | ----------------------------- | ------------------------------------------------- |
| `google-headers` (default) | `X-Cesteral-Google-*`         | Google credentials via request headers            |
| `jwt`                      | `Authorization: Bearer <JWT>` | HS256 shared-secret JWT (`MCP_AUTH_SECRET_KEY`)   |
| `oauth`                    | `Authorization: Bearer <JWT>` | Access token from an external OAuth server (JWKS) |
| `none`                     | —                             | No authentication (development only)              |

Set via the `MCP_AUTH_MODE` environment variable. In `google-headers` mode, send `X-Cesteral-Google-Auth-Type` (`service_account` or `oauth2`) plus either `X-Cesteral-Google-Credentials` (base64 service account JSON) or `X-Cesteral-Google-Client-Id` / `X-Cesteral-Google-Client-Secret` / `X-Cesteral-Google-Refresh-Token`.

## Prerequisites

1. **Node.js** 26 or later and **pnpm** 10 or later
2. **Google Cloud project** with the Display & Video 360 API enabled
3. **Service account** with DV360 access (see [SERVICE_ACCOUNT_SETUP.md](./docs/SERVICE_ACCOUNT_SETUP.md))

## Installation

```bash
# From monorepo root
pnpm install

# Build the package
cd packages/dv360-mcp
pnpm run build
```

## Configuration

### Stdio (Claude Desktop and other local clients)

In stdio mode the server reads a service account (or, for a developer's own login, an OAuth2 user refresh token) from the environment:

```json
{
  "mcpServers": {
    "dv360-mcp-local": {
      "command": "node",
      "args": ["/absolute/path/to/packages/dv360-mcp/dist/index.js"],
      "env": {
        "DV360_SERVICE_ACCOUNT_FILE": "/absolute/path/to/service-account.json"
      }
    }
  }
}
```

`DV360_SERVICE_ACCOUNT_JSON` (base64-encoded JSON) can be used instead of the file path. See [CLAUDE_DESKTOP_SETUP.md](./docs/CLAUDE_DESKTOP_SETUP.md).

To run as your own DV360 user instead, set `DV360_CLIENT_ID`, `DV360_CLIENT_SECRET` and `DV360_REFRESH_TOKEN` (all three, and no service account); see [OAUTH_USER_SETUP.md](./docs/OAUTH_USER_SETUP.md).

### HTTP

```bash
cd packages/dv360-mcp
cp .env.example .env
```

In HTTP mode each client sends its own Google credentials in the `X-Cesteral-Google-*` headers (see above); the server holds none.

### Environment Variables

| Variable                      | Default                                  | Description                                   |
| ----------------------------- | ---------------------------------------- | --------------------------------------------- |
| `DV360_MCP_PORT`              | `3002`                                   | HTTP server port                              |
| `DV360_MCP_HOST`              | `127.0.0.1` (`0.0.0.0` in production)    | HTTP bind address (`MCP_HTTP_HOST` overrides) |
| `MCP_AUTH_MODE`               | `google-headers`                         | `google-headers`, `jwt`, `oauth`, `none`      |
| `MCP_AUTH_SECRET_KEY`         | —                                        | Required for `jwt`                            |
| `DV360_API_BASE_URL`          | `https://displayvideo.googleapis.com/v4` | DV360 API base URL                            |
| `DV360_RATE_LIMIT_PER_MINUTE` | `6`                                      | Requests per minute per advertiser/partner    |
| `DV360_SERVICE_ACCOUNT_FILE`  | —                                        | Service account path (stdio)                  |
| `DV360_SERVICE_ACCOUNT_JSON`  | —                                        | Base64 service account JSON (stdio)           |
| `DV360_CLIENT_ID`             | —                                        | OAuth client ID (stdio, user login)           |
| `DV360_CLIENT_SECRET`         | —                                        | OAuth client secret (stdio, user login)       |
| `DV360_REFRESH_TOKEN`         | —                                        | OAuth refresh token (stdio, user login)       |

Shared variables (`LOG_LEVEL`, `OTEL_*`, `MCP_ALLOWED_HOSTS`, …) are described in [ENV-VARIABLES-GUIDE.md](../../docs/guides/ENV-VARIABLES-GUIDE.md).

## Development

```bash
# From repo root
./scripts/dev-server.sh dv360-mcp

# Or directly
cd packages/dv360-mcp
pnpm run dev:http          # Start with hot reload (http://localhost:3002)
pnpm run build             # Build TypeScript
pnpm run typecheck         # Type checking
pnpm run test              # Run tests
pnpm run lint              # Lint
pnpm run generate:schemas  # Regenerate DV360 schemas from the live Discovery document
```

```bash
curl http://localhost:3002/health

curl -X POST http://localhost:3002/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
```

## Architecture

- **`src/index.ts`** - Entry point (stdio or HTTP)
- **`src/config/`** - Environment configuration
- **`src/mcp-server/server.ts`** - MCP server definition
- **`src/mcp-server/tools/definitions/`** - One file per tool; `index.ts` exports `allTools`
- **`src/services/dv360/`** - DV360 HTTP client and service
- **`src/generated/schemas/`** - Generated TypeScript types and Zod schemas (committed)

Schema generation (`pnpm run generate:schemas`) fetches the live Discovery document, so it is not part of `build`. See [ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Documentation

- **[CLAUDE_DESKTOP_SETUP.md](./docs/CLAUDE_DESKTOP_SETUP.md)** - Claude Desktop integration guide
- **[SERVICE_ACCOUNT_SETUP.md](./docs/SERVICE_ACCOUNT_SETUP.md)** - GCP service account setup
- **[ARCHITECTURE.md](./docs/ARCHITECTURE.md)** - Architecture, dynamic entity schema, and generated schemas
- **[openapi-schema-extraction-spec.md](./docs/openapi-schema-extraction-spec.md)** - Design of the schema extraction pipeline

## Troubleshooting

### Authentication errors

At startup in stdio mode without credentials the server logs `No DV360 service account credentials found in env vars`. Check the credentials:

```bash
# File-based credentials
jq . /path/to/service-account.json

# Base64 credentials
echo $DV360_SERVICE_ACCOUNT_JSON | base64 -d | jq .
```

Then check that the DV360 API is enabled in the GCP project and that the service account has been added as a user in DV360 at the partner or advertiser level.

### API rate limiting

The server rate-limits per advertiser (default: 6 requests/minute, `DV360_RATE_LIMIT_PER_MINUTE`). A call that names only a partner draws on a per-partner bucket at the same default; every call, custom-bidding uploads (`:uploadScript`/`:uploadRules`, `media.upload`, `scripts`/`rules.create`) included, draws one token. DV360's own quota could not be confirmed from a primary source; see `dv360.rate_limit_default` in `platform-facts.json` before raising it. The limiter is per process, so the effective limit scales with the number of instances.

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/dv360?utm_source=github&utm_medium=package-readme&utm_campaign=dv360-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20DV360%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=dv360-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
