# @cesteral/shared

Shared infrastructure utilities, authentication, and types for Cesteral MCP servers.

## Installation

All MCP server packages depend on this package via pnpm workspace protocol (`workspace:*`). No separate installation is needed.

## Modules

### Authentication (`/auth`)

| Module                           | Key Exports                                                                                                        | Purpose                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `auth-strategy.ts`               | `AuthStrategy`, `AuthInfo`, `AuthResult`, `createAuthStrategy()`                                                   | Pluggable auth strategy factory (`google-headers`, `jwt`, `oauth`, `none`)                                                |
| `bearer-auth-strategy-base.ts`   | `BearerAuthStrategyBase`                                                                                           | Abstract base for platform-specific bearer auth (Meta, LinkedIn, TikTok, Pinterest, Snapchat, Amazon DSP, Microsoft Ads)  |
| `google-auth.ts`                 | `GoogleAuthAdapter`, `ServiceAccountAuthAdapter`, `OAuth2RefreshTokenAuthAdapter`, `parseCredentialsFromHeaders()` | Google OAuth2/SA token management with caching                                                                            |
| `jwt.ts`                         | `verifyJwt()`, `createJwt()`, `extractBearerToken()`, `decodeJwtPayload()`                                         | JWT verification (requires `sub`, `exp`, `iat`) and creation via `jose`; unverified decoding for inspection only          |
| `oauth-jwks.ts`                  | `OAuthJwksAuthStrategy`, `loadOAuthJwksConfig()`                                                                   | `oauth` mode: verifies tokens from an external authorization server against its JWKS (`MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`) |
| `oauth2-refresh-adapter-base.ts` | `OAuth2RefreshAdapterBase`                                                                                         | Base for platform adapters that exchange a refresh token for access tokens                                                |
| `tool-scopes.ts`                 | `SCOPE_READ`, `SCOPE_WRITE`, `requiredScopeForTool()`                                                              | `mcp:read` / `mcp:write` scope enforcement per `tools/call`                                                               |
| `fingerprint.ts`                 | `fingerprintCredentials()`, `fingerprintAppCredentials()`                                                          | Credential fingerprints for session binding                                                                               |

#### Example: Creating an auth strategy

```typescript
import { createAuthStrategy } from "@cesteral/shared";

const strategy = createAuthStrategy("jwt", { jwtSecret: process.env.MCP_AUTH_SECRET_KEY });
const result = await strategy.verify(request.headers);
// result: { authInfo, googleAuthAdapter?, platformAuthAdapter?, credentialFingerprint? }
```

### Utilities (`/utils`)

`src/utils/` is grouped by concern, and everything is re-exported from the package root, so import from `@cesteral/shared`, not from a folder:

| Folder           | Holds                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `mcp/`           | Tool, prompt and resource factories, tool search, bulk helpers, pagination, untrusted-content marking       |
| `transport/`     | HTTP transport, server bootstrap, server card, config, session store                                        |
| `http/`          | Upstream fetch with retry, rate limiter, downloads, multipart, creative asset resolution                    |
| `money/`         | ISO 4217 minor-unit conversion and the per-session `CurrencyCache` for entity snapshots                     |
| `observability/` | Logger, telemetry, metrics, request and trace context, interaction logger, secret redaction                 |
| `reporting/`     | Report polling, view, CSV store and resource, spill, computed metrics, date presets                         |
| `conformance/`   | Fixtures and tools registered only when `MCP_INCLUDE_CONFORMANCE_TOOLS` / `MCP_CONFORMANCE_FIXTURES` is set |

The module tables below name files without their folder.

#### Core Infrastructure

| Module                          | Key Exports                                                         | Purpose                                                                   |
| ------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `server-bootstrap.ts`           | `bootstrapMcpServer()`, `detectTransportMode()`                     | Main orchestrator: OTEL init, stdio/HTTP branching, graceful shutdown     |
| `mcp-http-transport-factory.ts` | `createMcpHttpTransport()`, `startMcpHttpServer()`                  | Hono-based MCP HTTP transport with CORS, session management, RFC 9728     |
| `mcp-transport-helpers.ts`      | `SessionManager`, `validateSessionReuse()`, `buildAllowedOrigins()` | Session lifecycle, credential fingerprinting, protocol version validation |
| `config-base.ts`                | `BaseConfigSchema`, `getBaseEnvConfig()`, `parseConfigWithSchema()` | Zod-based environment configuration with defaults                         |

#### Tool Registration

| Module                        | Key Exports                                                                      | Purpose                                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool-handler-factory.ts`     | `registerToolsFromDefinitions()`, `ToolDefinitionForFactory`                     | Core factory that eliminates ~90 lines of boilerplate per server. Handles Zod validation, OTEL spans, JWT scope enforcement, interaction logging, response formatting, error handling |
| `prompt-handler-factory.ts`   | `registerPromptsFromDefinitions()`                                               | Prompt registration with standardized handling                                                                                                                                        |
| `resource-handler-factory.ts` | `registerStaticResourcesFromDefinitions()`                                       | Static resource registration                                                                                                                                                          |
| `platform-server-factory.ts`  | `createPlatformMcpServer()`                                                      | Builds a platform's `McpServer`: server info, tools, resources, `report-csv://`, conformance fixtures and prompts, in a fixed registration order                                      |
| `zod-helpers.ts`              | `extractZodShape()`                                                              | Unwraps a `.transform()` ZodPipe to the object shape for SDK registration                                                                                                             |
| `tool-search.ts`              | `createToolSearchTool()`                                                         | The `*_search_tools` discovery tool every server registers                                                                                                                            |
| `cross-platform-prompts.ts`   | `CROSS_PLATFORM_PROMPTS`                                                         | The single source of the fleet-wide `cross_platform_*` prompts                                                                                                                        |
| `untrusted-content.ts`        | `NO_UNTRUSTED_CONTENT`, `untrustedResultMeta()`                                  | Untrusted-content declarations and result markers                                                                                                                                     |
| `write-outcome.ts`            | `writeOutcomeApplied()`, `writeOutcomeUnknown()`, `classifyUpstreamWriteError()` | The `applied` / `refused` / `unknown` outcome of a write tool                                                                                                                         |
| `snapshot-parents.ts`         | `buildSnapshotParents()`                                                         | The `parents` field of a `NormalizedEntitySnapshot`                                                                                                                                   |

#### Example: Building a server

A server's `mcp-server/server.ts` passes its data to `createPlatformMcpServer()`, which registers tools, resources and prompts through the factories above (abridged from `meta-mcp`):

```typescript
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createPlatformMcpServer } from "@cesteral/shared";

return createPlatformMcpServer({
  sdk: { McpServer, ResourceTemplate },
  logger,
  sessionId,
  packageName: "meta-mcp",
  platform: "meta",
  version: packageJson.version,
  description: "...",
  instructions: "...",
  tools: allTools,
  resources: allResources,
  prompts: promptRegistry.values(),
  workflowIdByToolName: metaWorkflowIdByToolName,
  manifestUrl: new URL("../cesteral-manifest.json", import.meta.url),
  sessionServiceStore,
});
```

#### Session Management

| Module                | Key Exports                         | Purpose                                                             |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| `session-store.ts`    | `SessionServiceStore<T>`            | Typed Map from sessionId to services with credential fingerprinting |
| `session-resolver.ts` | `resolveSessionServicesFromStore()` | Session lookup with descriptive error on missing sessions           |

#### Example: Session store

```typescript
import { SessionServiceStore, resolveSessionServicesFromStore } from "@cesteral/shared";

const store = new SessionServiceStore<MyServices>();
store.set(sessionId, services);
const services = resolveSessionServicesFromStore(store, sdkContext);
```

#### Networking & HTTP

| Module                  | Key Exports                | Purpose                                                   |
| ----------------------- | -------------------------- | --------------------------------------------------------- |
| `fetch-with-timeout.ts` | `fetchWithTimeout()`       | Fetch with AbortController timeout and request ID tracing |
| `retryable-fetch.ts`    | `executeWithRetry()`       | Exponential backoff on 429/5xx with Retry-After support   |
| `download-file.ts`      | `downloadFileToBuffer()`   | URL-to-buffer download for platform upload tools          |
| `multipart-form.ts`     | `buildMultipartFormData()` | Multipart/form-data construction for binary file uploads  |

#### Rate Limiting

| Module            | Key Exports                                  | Purpose                                                                                                                    |
| ----------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `rate-limiter.ts` | `RateLimiter`, `createPlatformRateLimiter()` | In-memory sliding window rate limiter with wildcard pattern support; queues a call (FIFO per key) rather than failing fast |

#### Example: Rate limiter

```typescript
import { createPlatformRateLimiter } from "@cesteral/shared";

const limiter = createPlatformRateLimiter("dv360", 100); // 100 req/min on keys matching "dv360:*"
await limiter.consume(`dv360:${sessionId}`); // waits for room; rejects with RateLimited only past two windows of queue
```

#### Logging & Errors

| Module                  | Key Exports                                                                | Purpose                                                                  |
| ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `logger.ts`             | `createLogger()`                                                           | Pino logger factory with pino-pretty in development                      |
| `mcp-errors.ts`         | `McpError`, `JsonRpcErrorCode`, `ErrorHandler`                             | Structured MCP error handling with JSON-RPC code mapping                 |
| `request-context.ts`    | `runWithRequestContext()`, `getRequestContext()`, `createRequestContext()` | AsyncLocalStorage-based request correlation with UUIDs                   |
| `interaction-logger.ts` | `InteractionLogger`                                                        | Append-only JSONL logger with file rotation and optional GCS persistence |

#### Example: Error handling

```typescript
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";

throw new McpError(JsonRpcErrorCode.NotFound, "Campaign not found", { campaignId });
// Automatically serialized to JSON-RPC error response by the tool factory
```

#### Telemetry

| Module         | Key Exports                                                                                                | Purpose                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `telemetry.ts` | `initializeOpenTelemetry()`, `withToolSpan()`, `otelLogMixin()`, `shutdownOpenTelemetry()`                 | OpenTelemetry SDK init with GCP Cloud Run detection, span helpers                              |
| `metrics.ts`   | `recordToolExecution()`, `registerActiveSessionsGauge()`, `recordAuthValidation()`, `recordRateLimitHit()` | Business metrics: tool execution counters/histograms, session gauges, auth/rate-limit counters |

#### Validation & Helpers

| Module                         | Key Exports                                                 | Purpose                                         |
| ------------------------------ | ----------------------------------------------------------- | ----------------------------------------------- |
| `client-validation-helpers.ts` | `validateRequiredFields()`, `checkReadOnlyFields()`         | Client-side entity validation without API calls |
| `elicitation-helpers.ts`       | `elicitArchiveConfirmation()`, `elicitDeleteConfirmation()` | User confirmation for irreversible operations   |
| `bulk-operation-schemas.ts`    | `BulkOperationResultSchema`                                 | Zod schema for bulk operation results           |

#### Conformance Testing

| Module                      | Key Exports                                                          | Purpose                                                                               |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `conformance-echo-tool.ts`  | `conformanceTools`                                                   | 6 test tools (echo, text, logging, elicitation variants) for MCP protocol conformance |
| `conformance-fixtures.ts`   | `conformanceResources`, `conformancePrompts`                         | Test resources and prompts                                                            |
| `tool-examples-resource.ts` | `createToolExamplesResource()`, `createServerCapabilitiesResource()` | Auto-generated MCP Resources from tool metadata                                       |

### Governance (`/governance`)

Decision-token verification for governed writes and the replay (jti) store: `verifyDecisionToken()`, `resolveTokenMode()`, `InMemoryJtiStore`, `FirestoreJtiStore`, `initializeGovernanceRuntime()`. See [governance-runtime.md](../../docs/architecture/governance-runtime.md).

### Types (`/types`)

| Module                                                                          | Key Exports                                                              | Purpose                                                                         |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `tool-types.ts`                                                                 | `ToolDefinition`, `SdkContext`, `ResourceDefinition`, `ElicitResultLike` | Core type definitions for tool/resource registration                            |
| `cesteral-annotations.ts`, `normalized-entity-snapshot.ts`, `dry-run-result.ts` | `CesteralToolAnnotations`, `NormalizedEntitySnapshot`, `DryRunResult`    | The governed-write contract types, re-exported from `@cesteral/contract-schema` |

## Usage

```typescript
// Import utilities
import { createLogger, McpError, JsonRpcErrorCode } from "@cesteral/shared/utils";

// Import auth
import { createAuthStrategy, verifyJwt } from "@cesteral/shared/auth";

// Or import everything from barrel
import { createLogger, createAuthStrategy, registerToolsFromDefinitions } from "@cesteral/shared";
```

`@cesteral/shared/testkit` holds the parameterised test suites the servers share (`describeSchemaSizeGuard`, `describeCrossServerContract`, `describeServerCard`, `describeTerminalConfirmation`). It imports `vitest`, so import it from tests only.

## Context Efficiency Standards

- If a tool defines `outputSchema`, keep text responses concise and return full payload via `structuredContent`.
- Avoid embedding large JSON blobs in human-readable text fields.
- Keep tool descriptions short; place detailed workflows in MCP prompts/resources.
- Prefer compact default text formatting in shared tool handlers unless pretty output is explicitly required.

## Development

```bash
pnpm run build       # Build
pnpm run typecheck   # Type check
pnpm run test        # Test
pnpm run lint        # Lint
```

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

## License

Apache License 2.0 -- see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; Cesteral Intelligence and higher-level governance features live outside this repository.
