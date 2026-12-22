# Environment Variables Guide

Every server reads its configuration from environment variables. The authoritative list for a server is its `src/config/index.ts` (server settings) plus `packages/shared/src/utils/transport/config-base.ts` (settings every server shares); each package's `.env.example` is a commented template of both.

For the credentials a client passes to a server (stdio env vars and HTTP headers), see the generated [client configuration reference](client-config-reference.md).

## How `.env` is loaded

A server loads `.env` from its **current working directory** only (`loadDotEnv()` in `config-base.ts`); it does not search parent directories. `./scripts/dev-server.sh <server>` and `pnpm --filter @cesteral/<server> dev:http` both run the server from its package directory, so put the file there:

```bash
cp packages/meta-mcp/.env.example packages/meta-mcp/.env
# edit packages/meta-mcp/.env
./scripts/dev-server.sh meta-mcp
```

The root `.env.example` is a combined template covering every server. It is only read if you start a server from the repository root.

Variables already set in the environment win over `.env`. On Cloud Run nothing reads `.env`: Terraform sets plain values and Secret Manager references per service (`mcp_secret_env_vars` in `terraform/variables.tf`; see [deployment-instructions.md](deployment-instructions.md)).

## Shared variables

| Variable                                                                                           | Default                                                     | Purpose                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_TRANSPORT_MODE`                                                                               | `stdio` when stdin is piped, else `http`                    | `stdio` or `http`                                                                                                                                                            |
| `MCP_AUTH_MODE`                                                                                    | the server's platform mode                                  | `<platform mode>`, `jwt`, `oauth` or `none`; see [Auth modes](#auth-modes)                                                                                                   |
| `MCP_AUTH_SECRET_KEY`                                                                              | —                                                           | HS256 secret for `jwt` mode (required there)                                                                                                                                 |
| `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`                                             | —                                                           | Required for `oauth` mode: the authorization server's issuer, its JWKS endpoint, and this server's resource URI (the token audience)                                         |
| `MCP_AUTHORIZATION_SERVERS`                                                                        | —                                                           | Listed as `authorization_servers` in `/.well-known/oauth-protected-resource`                                                                                                 |
| `MCP_RESOURCE_DOCS_URI`                                                                            | —                                                           | Listed as `resource_documentation` in the same document                                                                                                                      |
| `MCP_HTTP_PORT`                                                                                    | the server's port in `registry.json`                        | HTTP port; the per-server `<NAME>_MCP_PORT` overrides it                                                                                                                     |
| `MCP_HTTP_HOST`                                                                                    | `127.0.0.1`, or `0.0.0.0` when `NODE_ENV=production`        | Bind address; the per-server `<NAME>_MCP_HOST` overrides it                                                                                                                  |
| `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`                                                         | —                                                           | CSV allow-lists for the DNS-rebinding Host/Origin checks ([http-transport-security.md](../architecture/http-transport-security.md)); `*` is a literal origin, not a wildcard |
| `MCP_STATEFUL_SESSION_TIMEOUT_MS`                                                                  | `3600000`                                                   | Idle timeout of a 2025-era session                                                                                                                                           |
| `MCP_REQUEST_STATE_SECRET`                                                                         | derived from `MCP_AUTH_SECRET_KEY`, else random per process | 32+ character key that seals destructive-op confirmation `requestState`; must be the same on every instance ([confirmation-mrtr.md](../architecture/confirmation-mrtr.md))   |
| `MCP_ELICIT_DESTRUCTIVE`                                                                           | —                                                           | `skip` lets irreversible operations run without a confirmation channel                                                                                                       |
| `NODE_ENV`                                                                                         | `development`                                               | `development`, `production` or `test`                                                                                                                                        |
| `LOG_LEVEL`, `MCP_LOG_LEVEL`                                                                       | `info`, `debug`                                             | Pino log level; level of MCP logging notifications                                                                                                                           |
| `OTEL_ENABLED`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_*_ENDPOINT`                               | `false`                                                     | OpenTelemetry traces and metrics ([telemetry-governance.md](../governance/telemetry-governance.md))                                                                          |
| `INTERACTION_LOG_MODE`, `GCS_BUCKET_NAME`                                                          | `gcs` if a bucket is set, else `file`                       | Where tool-call records go ([observability.md](observability.md))                                                                                                            |
| `REPORT_SPILL_BUCKET`, `REPORT_SPILL_*`                                                            | —                                                           | Large report CSV spill to GCS ([report-csv-spill.md](../architecture/report-csv-spill.md))                                                                                   |
| `GOVERNANCE_TOKEN_MODE` (and its overrides)                                                        | `off`, or `enforce` when `K_SERVICE` is set                 | Decision-token verification ([decision-token-rollout-and-rotation.md](../governance/decision-token-rollout-and-rotation.md))                                                 |
| `GOVERNANCE_DECISION_TOKEN_SECRET`, `GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS`                    | —                                                           | Decision-token signing secret, and the previous one during rotation                                                                                                          |
| `GOVERNANCE_JTI_STORE`, `GOVERNANCE_JTI_COLLECTION`, `GOVERNANCE_ALLOW_INMEMORY_JTI_UNDER_ENFORCE` | in-memory store                                             | Decision-token replay store ([governance-runtime.md](../architecture/governance-runtime.md))                                                                                 |

## Auth modes

Each server's `MCP_AUTH_MODE` takes its platform mode, `jwt`, `oauth` or `none`. The platform mode is the default.

| Server                        | Platform mode       |
| ----------------------------- | ------------------- |
| dbm-mcp, dv360-mcp, cm360-mcp | `google-headers`    |
| gads-mcp                      | `gads-headers`      |
| sa360-mcp                     | `sa360-headers`     |
| ttd-mcp                       | `ttd-token`         |
| meta-mcp                      | `meta-bearer`       |
| linkedin-mcp                  | `linkedin-bearer`   |
| tiktok-mcp                    | `tiktok-bearer`     |
| pinterest-mcp                 | `pinterest-bearer`  |
| snapchat-mcp                  | `snapchat-bearer`   |
| amazon-dsp-mcp                | `amazon-dsp-bearer` |
| msads-mcp                     | `msads-bearer`      |

In the platform mode, each HTTP request carries the platform credentials as headers. In `jwt`, `oauth` and `none` mode, and in stdio, the server reads the platform credentials from its environment instead. `none` does no caller authentication at all: bind it to loopback only.

## Per-server variables

Every server also reads `<NAME>_MCP_PORT` and `<NAME>_MCP_HOST` (`AMAZON_DSP_MCP_PORT`, `META_MCP_PORT`, ...), its `<NAME>_API_BASE_URL` (except dbm-mcp, which calls Bid Manager through the Google client library), and `<NAME>_RATE_LIMIT_PER_MINUTE`. The base URL and rate-limit defaults are recorded in `platform-facts.json`; raise a rate limit only when the platform's published quota supports it.

| Server         | Credentials (environment)                                                                                                                                      | Other settings                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dbm-mcp        | `SERVICE_ACCOUNT_FILE` or `SERVICE_ACCOUNT_JSON`, or `DBM_CLIENT_ID` + `DBM_CLIENT_SECRET` + `DBM_REFRESH_TOKEN`                                               | `GCP_PROJECT_ID`, `REPORT_POLL_*`, `REPORT_QUERY_RETRIES`, `REPORT_RETRY_COOLDOWN_MS`, `REPORT_SYNC_MAX_WALL_TIME_MS`                                                |
| dv360-mcp      | `DV360_SERVICE_ACCOUNT_FILE` or `DV360_SERVICE_ACCOUNT_JSON`, or `DV360_CLIENT_ID` + `DV360_CLIENT_SECRET` + `DV360_REFRESH_TOKEN`                             |                                                                                                                                                                      |
| cm360-mcp      | `CM360_SERVICE_ACCOUNT_FILE` or `CM360_SERVICE_ACCOUNT_JSON`, or `CM360_CLIENT_ID` + `CM360_CLIENT_SECRET` + `CM360_REFRESH_TOKEN`                             |                                                                                                                                                                      |
| ttd-mcp        | `TTD_API_TOKEN`                                                                                                                                                | `TTD_USE_SANDBOX`, `TTD_GRAPHQL_URL`, `TTD_ALLOW_UNVERIFIED_MUTATION_BULK` (see [#231](https://github.com/cesteral/mcp-open-advertising/issues/231)), `TTD_REPORT_*` |
| gads-mcp       | `GADS_CLIENT_ID`, `GADS_CLIENT_SECRET`, `GADS_REFRESH_TOKEN`, `GADS_LOGIN_CUSTOMER_ID` (optional)                                                              |                                                                                                                                                                      |
| sa360-mcp      | `SA360_CLIENT_ID`, `SA360_CLIENT_SECRET`, `SA360_REFRESH_TOKEN`, `SA360_LOGIN_CUSTOMER_ID` (optional)                                                          | `SA360_V2_API_BASE_URL`, `SA360_V2_RATE_LIMIT_PER_MINUTE`                                                                                                            |
| meta-mcp       | `META_ACCESS_TOKEN`; `META_APP_ID`, `META_APP_SECRET`                                                                                                          | `META_API_VERSION`, `META_VIDEO_UPLOAD_*`, `MCP_SKILLS_ENABLED` (prototype Skills over MCP, off by default)                                                          |
| linkedin-mcp   | `LINKEDIN_ACCESS_TOKEN`, or `LINKEDIN_CLIENT_ID` + `LINKEDIN_CLIENT_SECRET` + `LINKEDIN_REFRESH_TOKEN`                                                         | `LINKEDIN_API_VERSION`                                                                                                                                               |
| tiktok-mcp     | `TIKTOK_ADVERTISER_ID` with `TIKTOK_ACCESS_TOKEN` (+ `TIKTOK_APP_ID`, `TIKTOK_APP_SECRET` to list advertisers), or + `TIKTOK_REFRESH_TOKEN` (refused)          | `TIKTOK_API_VERSION`, `TIKTOK_REPORT_*`, `TIKTOK_VIDEO_UPLOAD_*`, `TIKTOK_COPY_TASK_*`                                                                               |
| pinterest-mcp  | `PINTEREST_AD_ACCOUNT_ID` with `PINTEREST_ACCESS_TOKEN`, or `PINTEREST_APP_ID` + `PINTEREST_APP_SECRET` + `PINTEREST_REFRESH_TOKEN`                            | `PINTEREST_API_VERSION`, `PINTEREST_REPORT_*`, `PINTEREST_VIDEO_UPLOAD_*`                                                                                            |
| snapchat-mcp   | `SNAPCHAT_AD_ACCOUNT_ID` with `SNAPCHAT_ACCESS_TOKEN`, or `SNAPCHAT_APP_ID` + `SNAPCHAT_APP_SECRET` + `SNAPCHAT_REFRESH_TOKEN`; `SNAPCHAT_ORG_ID`              | `SNAPCHAT_REPORT_*`, `SNAPCHAT_IMAGE_UPLOAD_*`, `SNAPCHAT_VIDEO_UPLOAD_*`                                                                                            |
| amazon-dsp-mcp | `AMAZON_DSP_PROFILE_ID` with `AMAZON_DSP_ACCESS_TOKEN` + `AMAZON_DSP_CLIENT_ID`, or `AMAZON_DSP_APP_ID` + `AMAZON_DSP_APP_SECRET` + `AMAZON_DSP_REFRESH_TOKEN` | `AMAZON_DSP_API_VERSION`, `AMAZON_DSP_REFRESH_TOKEN_ISSUED_AT`, `AMAZON_DSP_REFRESH_TOKEN_WARN_AGE_DAYS`, `AMAZON_DSP_REPORT_*`                                      |
| msads-mcp      | `MSADS_ACCESS_TOKEN`, `MSADS_DEVELOPER_TOKEN`, `MSADS_CUSTOMER_ID`, `MSADS_ACCOUNT_ID`                                                                         | `MSADS_CAMPAIGN_API_BASE_URL`, `MSADS_CUSTOMER_API_BASE_URL`, `MSADS_REPORTING_API_BASE_URL`, `MSADS_REPORT_*`                                                       |

Which credential combinations a server accepts, and which it prefers, is in the [client configuration reference](client-config-reference.md); `scripts/lib/client-configs.test.mjs` keeps that reference in line with what each server reads.

## Troubleshooting

- **`[config] WARNING: .env file not found at ...`** — the server was started from a directory with no `.env`. The path in the message is where it looked.
- **`[config] Configuration validation failed`** — the following lines name each invalid setting (for example an `MCP_AUTH_MODE` the server does not accept).
- **A changed value has no effect** — restart the server; `.env` is read once at startup, and a variable already exported in your shell overrides the file.
