# CLAUDE.md

Guidance for Claude Code (claude.ai/code) when working in this repository. The public fleet overview — server list, API versions, tool counts — lives in [README.md](README.md); ports, tool prefixes and per-server metadata are in [registry.json](registry.json). This file covers **how the repo is structured and how to work in it**: architecture patterns, conventions, gotchas, and cross-cutting subsystems.

## Project Overview

Cesteral is an AI-native programmatic advertising optimization platform built on independent MCP (Model Context Protocol) servers — one per ad platform — plus a shared workspace package. Each server is purpose-built around the platform's API client and auth model.

## Public Repository: Name Only the Ad Platforms

This repo is open source. Everything written for it is public: code, comments, docs, tests, fixtures, verification ledgers, commit messages, branch names, PR descriptions and issues. Name only the ad platforms and their documented APIs, never anyone else.

- **No agencies, holding companies, clients or employers**, by name, abbreviation or brand, and no account, seat, partner or advertiser named after one.
- **No details of real accounts used for testing**: no account, advertiser, partner, profile, campaign, creative or asset IDs, no account names, and no currency, country or account count that singles one out. In a ledger, PR or commit, write "the test account", "the test advertiser" or "a second advertiser".
- **IDs in examples and tests** are either the platform's own documentation examples or obvious placeholders (`123456789`, `act_123`).
- **Vendor specs** can carry third-party names in examples or enum values. Strip them in the generator, not by hand-editing generated output (`pinterest-mcp/scripts/generate-types.ts`, `amazon-dsp-mcp/scripts/generate-schemas.ts`).
- **Before you push or open a PR**, check your diff, commit message and PR body for any of the above. Rewriting public history afterwards is costly and never complete.

## Security and Authorization Rules

These rules apply to everyone working in this repo, people and AI agents alike, and cover this repo and Cesteral's own packages and hosted environments. They do not restrict running, building or deploying your own copy under the license. They add to [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md). "The owner" is the repository owner at Cesteral. If you are unsure whether a rule applies, assume it does and ask the owner privately.

- **Keep unresolved security findings private, and their remediation too.** Report a suspected vulnerability as SECURITY.md describes, never in a public issue, PR, discussion or comment. Until the owner approves disclosure, keep the analysis, reproduction, tests and patch out of every public place, including this repo's branches and PRs, forks, gists and CI logs. A repository admin can open a draft GitHub security advisory and add collaborators to work on them there. The fix and its advisory are then published together, under SECURITY.md's coordinated disclosure policy. This is the exception to CONTRIBUTING.md's guidance to open an issue first and to explain what changed and why in the PR. A dependency advisory that is already public is not covered. Nothing here limits a reporter's rights under that policy.
- **Put nothing sensitive in public text.** That covers branch names, commits, issues, comments, code, tests, fixtures, logs, screenshots and PR titles and descriptions. Sensitive means credentials and tokens, customer or account data, unresolved security findings, non-public details of hosted environments, and private discussions or documents. The naming rules above apply as well. If something sensitive is pushed, treat it as disclosed: tell the owner privately at once (security@cesteral.com) and have any exposed credential revoked. Deleting it is not enough.
- **Publish only with the owner's explicit approval of that release.** Publishing means npm packages, MCP Registry entries, container images and GitHub Releases. Pushing a `v*` or `contract-v*` tag starts a publication, so it needs the same approval. A merged version bump or a green CI run is not approval.
- **Use public documentation only, unless separately authorized.** For ad platforms, work from publicly available documentation and specs. Signing in to a platform, calling its API with real credentials (reads included), and using partner-only or confidential material each need the owner's authorization first. Tests mock external APIs, as CONTRIBUTING.md requires.
- **Get an independent review of high-risk changes before merge.** High-risk means authentication, sessions and credential handling; account scoping; write tools and their confirmation or decision-token checks; redaction and transport security; the contract packages; and release, deployment and infrastructure code. The reviewer is not the author, starts from the diff rather than the author's conclusions, and reviews the final commit. A later change to it needs another review. If the class is unclear, treat the change as high-risk. Review of an unreleased security fix stays private.
- **Development, live verification, publication and deployment are authorized separately.** Approval for one never implies another, and neither does merging a PR. Live verification means exercising a tool against a real platform account; its approval covers only the account and operations it names. Deployment means any change to a hosted environment; one that also builds and pushes images needs approval for both. If the scope of an approval is unclear, stop and ask.

## Essential Commands

```bash
pnpm install        # Install dependencies
pnpm run build      # Build all packages (Turborepo, dependency-ordered)
pnpm run typecheck  # Type check all packages
pnpm run test       # Run all tests
pnpm run clean      # Clean build artifacts

./scripts/dev-server.sh <server-name>            # Run a server locally on its correct port (e.g. dv360-mcp)
cd packages/<server-name> && pnpm run dev:http   # Or run directly
# Single package: cd packages/<server-name> && pnpm run <build|test|typecheck>
```

**Critical**: When modifying `@cesteral/shared`, rebuild all packages with `pnpm run build` — Turborepo handles dependency order and the `workspace:*` protocol propagates the changes.

## Monorepo Architecture

**pnpm workspace** monorepo managed by **Turborepo**. Workspace: `@cesteral/shared` (types, utilities, auth) + `@cesteral/contract-schema` (canonical **shape** of the `cesteral.*` annotations, dry-run/snapshot response schemas, and the manifest — the source of truth `@cesteral/shared` re-exports) + `@cesteral/contract-hash` (canonical tool-definition **hash**) + one package per MCP server.

- Build pipeline: `build` → `^build` (deps first), `typecheck`/`test` depend on `^build`
- ES modules, Target: ES2022, moduleResolution: bundler
- Each MCP server exposes tools via MCP for external AI agents (Claude Desktop, etc.)

## MCP Server Architecture Pattern

```
packages/{server-name}/src/
├── index.ts                              # Entry point
├── config/                               # Environment configuration
├── mcp-server/
│   ├── tools/definitions/{tool}.tool.ts  # Individual tool files
│   ├── tools/definitions/index.ts        # Exports allTools array
│   └── transports/streamable-http-transport.ts  # Hono + SDK WebStandardStreamableHTTPServerTransport
├── services/                             # Business logic + session services
└── utils/
```

A server's `mcp-server/server.ts` holds only its data (name, description, instructions, the tool / resource / prompt lists, the workflow-id map) and passes it to `createPlatformMcpServer()` from `@cesteral/shared`. The factory owns the server info, the interaction logger, tool / resource / prompt registration, the optional `report-csv://` template and the conformance fixtures, in one fixed registration order. That order is part of the wire contract: `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` follow it. Several `scripts/lib` ratchets and `shared` tests read `server.ts` as source (`platform-keys`, `definition-hash-resolver-coverage`), so keep the `platform: "<key>"` and `manifestUrl: new URL(...)` lines literal. An ungoverned server (`governed: false`, allowed only while it ships no write tool: dbm-mcp, and every new experimental read-only server) ships no manifest and so passes no `manifestUrl`.

### Creating a New MCP Tool

Each tool is a single file in `src/mcp-server/tools/definitions/` exporting three things:

1. **Zod schema** for parameter validation. It must be a `z.object` (optionally with `.superRefine` for per-type rules), never a top-level `z.discriminatedUnion`/`z.union`: the SDK publishes a union as an empty input schema, so clients see no parameters and the governed `definitionHash` covers `{}` (#228). Ratcheted by `scripts/lib/input-schema-wire.test.mjs`.
2. **Tool metadata** object with `name`, `description`, `inputSchema`
3. **Handler function** that returns `{ content: [{ type: "text", text: ... }] }`

Register by importing the tool definition in `tools/definitions/index.ts` and adding to the `allTools` array. `registerToolsFromDefinitions()` picks it up automatically — no switch statements or transport changes. Handlers focus on business logic; errors propagate to the factory's try/catch wrapper.

**A payload must not name another target than the arguments.** Governance approves, previews and pauses a write by the ids in its arguments, so a write tool that also forwards a free-form object (`data`, `items`, `options`, `additionalConfig`) refuses one that gives a named entity, parent or account another value: `withTargetConflicts` on the dry run, `assertNoTargetConflicts` on the real call before any prompt, read or write (`payload-target.ts` in `@cesteral/shared`). Put the named ids last where the request body is built, too. Test it with `describePayloadTargets` in the package's `*payload-targets-wire.test.ts`; `scripts/lib/payload-targets.test.mjs` fails for a tool that is neither tested nor exempt with a reason.

**An id argument must be in its platform's id form.** The tool factory refuses any declared id argument (`…Id`, `…Ids`, `…Urn`, at any depth) that is not in the form the server names in `idForms` (`server.ts`; helpers in `@cesteral/shared`'s `id-form.ts`), on a dry run and a real call, before a decision token is consumed or the tool's logic runs. Without `idForms` a server takes `PLAIN_ID`. Name the narrowest form the platform documents; `OPAQUE_TOKEN` and `FREE_TEXT` are only for values that never reach a URL path unencoded, and `scripts/lib/id-forms.test.mjs` lists each. The check is at run time so that no `definitionHash` moves. It does not cover direct `*Logic` calls, an id given at a prompt (check it with the same forms, as `dv360-mcp`'s `elicitation.ts` does) or ids inside a free-form payload: never build a path from a payload id without encoding it.

Every server also includes an auto-generated `*_search_tools` discovery tool registered via `createToolSearchTool({ platform, getTools })` in the same array (a SHOULD for every server type; `scripts/lib/contract-tiers.mjs`).

### Session Service Pattern

Per-session service instances hold authenticated API clients. Key components in `src/services/session-services.ts`:

- `SessionServiceStore<SessionServices>` — typed map from sessionId → services
- `createSessionServices()` — called on new session connect
- `resolveSessionServices(sdkContext)` — called inside tool handlers

Lifecycle: created on connect → available via `resolveSessionServices()` → cleaned up on close/timeout.

### MCP Prompts

On-demand workflow guidance for complex multi-step operations. Located in `src/mcp-server/prompts/`. Register in `prompts/index.ts` via the `promptRegistry` Map — each entry pairs a `Prompt` metadata object with a `generateMessage(args)` function that returns the prompt body.

**The fleet-wide prompts (`cross_platform_campaign_setup`, `cross_platform_performance_comparison`) have one source: `@cesteral/shared`'s `utils/mcp/cross-platform-prompts.ts`.** Every server imports them into its `promptRegistry`; never keep a local copy. They used to be copy-pasted into 12 servers and drifted into 6 variants of each, disagreeing about money units (#235). `scripts/lib/cross-platform-prompts.test.mjs` boots every server and fails if any renders text that differs from the shared module, if a package source defines either prompt name itself, or if a server stops registering them. Prompt and resource text may only name registered tools or prompts (`scripts/lib/prompt-tool-references.test.mjs`).

### Resource URIs

Every resource URI and template is namespaced by its server's tool prefix (registry `tool_prefix`): `{kind}://{prefix}` for a single document (`entity-hierarchy://ttd`), `{kind}://{prefix}/{item}` for a collection (`entity-schema://amazon_dsp/campaign`, `/all` for the aggregate). A client connected to several servers sees one flat resource space, so two servers must never publish the same URI (#235). `scripts/lib/resource-uri-namespacing.test.mjs` fails on an un-namespaced or shared URI, on a resource URI named in instructions, tool, prompt or resource text that no server serves, and on a `registry.json` resource the server does not serve. The shared helpers take the prefix: `createToolExamplesResource(tools, serverName, prefix)`, `createServerCapabilitiesResource({ namespace })`, and `ReportCsvStore({ namespace })` (set from `spillPlatform` by `createSessionBoundReportCsvStore`).

## Auth Mode Configuration

Each server has its own `MCP_AUTH_MODE` enum; the canonical list is in each package's `src/config/index.ts`. Common rules:

- Every server accepts `jwt` (HS256 shared-secret tokens, service-to-service) and `oauth` (JWKS verification of tokens from an external authorization server, for MCP OAuth clients; `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`; `packages/shared/src/auth/oauth-jwks.ts`) besides its platform mode and `none`. A token is never retried in the other mode
- `jwt` / `oauth` scopes `mcp:read` / `mcp:write` are enforced per `tools/call` with HTTP 403 `insufficient_scope`, only for a token that carries a `scope` claim (no claim = unrestricted). A held session takes a changed token only when it is the same principal's and removes no permission (`auth/session-widening.ts`), so a client can step up on the session it has; see [http-transport-security.md](docs/architecture/http-transport-security.md)
- **400 vs 401 on a failed `verify` (#445).** A missing or malformed header that is a connection setting, not a secret (an advertiser/account/customer id, a developer token, an OAuth client id, an invalid Google auth type), is thrown as `authSettingError()` from `@cesteral/shared` and answered with HTTP 400 (JSON-RPC `-32600` on the 2026-07-28 path), with the usual `error`/`hint` and no challenge. Everything else stays 401. A parser checks its secret headers first, so a request carrying no credential at all is still a 401. Callers can then tell "fix the connection's configuration" from "the credential is dead"
- **Account-unbound sessions (#447).** TikTok, Pinterest, Snapchat, Amazon DSP and Microsoft Ads open a session for a valid credential that names no ad account (no advertiser / profile / `X-MSAds-Account-Id` header; MS Ads still needs `X-MSAds-Customer-Id`). The verification carries `accountUnbound`, the transport stores it in the session's auth context, and `registerToolsFromDefinitions` then refuses every tool `isAccountFreeTool` does not name with `-32600` `account_not_selected`, before input parsing, admission or logic (the tool definitions carry no flag, so no hash moves). Account-free tools: `ACCOUNT_LISTING_TOOLS` (`assert-account-scope.ts`, the one list that also exempts them from the `X-Cesteral-Allowed-Accounts` allowlist) and `*_search_tools`. Gaining or losing an account is a new session, never a rebind (`session-widening.ts`). A new account-listing tool is added to that list; one that touches an account must not be
- `jwt` mode requires `MCP_AUTH_SECRET_KEY`; `jwt` and `oauth` expose the RFC 9728 endpoint at `/.well-known/oauth-protected-resource`. In `oauth` mode `authorization_servers` defaults to `MCP_OAUTH_ISSUER`. In `jwt` mode the document lists `authorization_servers` only when `MCP_AUTHORIZATION_SERVERS` is set; without it the server logs `oauth_prm_incomplete` at startup, because an MCP OAuth client then has no way to find a token issuer (#246)
- Every 401 from `/mcp` goes through the factory's `unauthorized()` helper, which adds `WWW-Authenticate` where the mode has a Bearer credential: `jwt` and `oauth` (with `resource_metadata`) and the `*-bearer` platform modes. The `*-headers` and `ttd-token` modes get no challenge, because their credentials travel in custom headers
- **Cache hints (#248, MCP 2026-07-28 `ttlMs`/`cacheScope`)** are set once in `createPlatformMcpServer()`: `tools/list`, `prompts/list`, `resources/templates/list` and the static schema/fields/examples resources are `public` for 1h; `resources/list` is `public` only on a server with no `report-csv://` (its listing is per-session); `report-csv://` is always `private`, with a TTL capped at the entry's own expiry. Only 2026-07-28 results carry the fields, so 2025-era clients never see them; `scripts/lib/cache-hints.test.mjs` and `packages/shared/tests/utils/cache-hints-wire.test.ts` drive the SDK's `createMcpHandler` directly
- `/mcp/server-card` serves the Final SEP-2127 Server Card (ext-server-card v1: identity, one `streamable-http` remote, protocol versions, Cesteral data under `_meta["io.github.cesteral/server-card"]`; `server-card-v1.ts`). Its `description` is registry `runtime_description`, which must stay within the v1 limit of 100 characters (`describeServerCard` checks it). Beside it, `/.well-known/mcp/server-card.json` (the pre-final SEP-2127 shape, kept because the governance layer reads its `deployment` block and v1 has no field for it) returns server discovery metadata (name, version, transports, auth modes, capabilities, the `untrusted_content` boundary, and the `operational` envelope — see [docs/architecture/server-card-operational-envelope.md](docs/architecture/server-card-operational-envelope.md)) on every server in every auth mode
- **DNS-rebinding protection on `/mcp`** (#241): the Host header (and Origin) are checked, keyed on the bind address; `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` configure it. A loopback bind is guarded by default; a hosted non-loopback bind is not checked on Host unless `MCP_ALLOWED_HOSTS` is set. `/health` and the `.well-known` documents are never guarded. The full rules are in [docs/architecture/http-transport-security.md](docs/architecture/http-transport-security.md).
- Server→client messages sent while handling a request (elicitation, `notifications/message`) must carry that request's id (SDK v2: `ctx.mcpReq.log` / `ctx.mcpReq.notify` are request-scoped; `ctx.mcpReq.elicitInput` is not and needs `{ relatedRequestId: ctx.mcpReq.id }`); otherwise they go to the standalone GET stream, which this fleet answers with 405, and a destructive-op confirmation never reaches the client. MCP Logging (`notifications/message`, the `logging` capability) is 2025-era only: a 2026-07-28 instance, built inside `runInServingEra("modern")`, declares and sends none (SEP-2577, [stateless-serving.md](docs/architecture/stateless-serving.md)). See [docs/architecture/http-transport-security.md](docs/architecture/http-transport-security.md).
- All platform auth adapters' `validate()` hit a cheap upstream endpoint (e.g. TTD's `{ __typename }` GraphQL ping, Meta's `/me`, MSAds' `User/Query`) on session creation and at a shared non-sliding five-minute maximum age on reuse, so invalid tokens fail fast at session establishment rather than on first tool call. Auth failures throw `McpError(JsonRpcErrorCode.Unauthorized)` so the transport factory maps them to HTTP 401 with the right `authErrorHint`.

Platform-specific auth adapters live **inside each server package** (not in shared) so adding a new platform never requires touching `@cesteral/shared`.

## Common Development Patterns

```typescript
// Error handling — use McpError or ErrorHandler from shared
import { McpError, ErrorHandler, JsonRpcErrorCode } from "@cesteral/shared";
// Generic: throw McpError.fromError(error)
// Domain-specific: throw new SomeError(message, { code: JsonRpcErrorCode.InternalError })
// In catch blocks: throw SomeDomainError.fromApiError(error)

// Logging — structured via Pino
import { createLogger } from "@cesteral/shared";
const logger = createLogger("component-name");

// Schema validation — always Zod
const params = schema.parse(rawInput);
```

The fleet is on **Zod 4**, which SDK v2 converts to JSON Schema draft 2020-12 itself (#242). Zod 3 habits that break: `z.record(V)` needs a key schema (`z.record(z.string(), V)`); `.refine(fn, params)` takes a static `params`, so a message or path that depends on the data goes in `.superRefine`; `ZodError.errors` is `.issues`; `ZodEffects` is gone (`.refine` keeps the `ZodObject`, `.transform` makes a `ZodPipe`); a wrong enum member or literal is one issue code, `invalid_value`; and `z.ZodTypeAny` parses to `unknown`, not `any`. Code that reads schema internals across packages uses `schema._zod.def`, never `instanceof` (each package can resolve its own zod).

## Entity Snapshots and `parents`

The governance layer parses a governed write's read partner `structuredContent` as a `NormalizedEntitySnapshot`, and rejects the preview of a write whose read returns anything else. So **every** read partner (`*_get_entity`, `amazon_dsp_get_commitment`, `tiktok_get_smart_plus_entity`) returns the snapshot at the top level beside its entity (`readPartnerSnapshotShape` in `@cesteral/shared`; an ungoverned entity kind returns no snapshot keys). `scripts/lib/readpartner-argmap.test.mjs` fails if one advertises no snapshot fields. The same `build*Snapshot` builder feeds dry-run `expectedPostState` and the before/after of a real write.

**Money in a snapshot (#417).** `amountMinor` is in the currency's ISO 4217 minor units and an unknown currency is `XXX`: convert with `majorToMinorUnits` / `microsToMinorUnits` from `@cesteral/shared`, never `× 100` or `Intl` digits (they differ for HUF, IQD and others). Never default to `USD`. Where the entity names no currency (Meta, TikTok, Snapchat, Pinterest, Google Ads, Microsoft Ads, DV360), read the account's through the service (cached per session with `CurrencyCache`), and only when there is an amount to label. Meta counts in its own per-currency offset and its integer is never rescaled (a consumer writes it back as `daily_budget`): where that unit is not the ISO one, or Meta's currency table does not list the code, the snapshot says `XXX`. The one exception is an Amazon DSP entity that names no currency (a create payload), which keeps its `USD` fallback because nothing a create can read names it.

`parents` (`campaign` / `insertion_order`, at most 4) lets a campaign-scoped control decide an ad-set / ad-group / line-item / ad write. Rules: only levels above the entity (an advertiser is `accountId`); **absent means unknown, never "none"** (omit the key, never send `[]`, never invent a name); the parent `id` is in the form the connector uses as that ancestor's `platformEntityId` (Google Ads: the numeric campaign id, not the resource name); build it with `buildSnapshotParents` from `@cesteral/shared`. It is an optional, additive field of the contract snapshot (contract 2.3.0). A snapshot may also carry `bid` (`{ amount }`, contract 2.10.0): absent means the read-back says nothing about a bid, `amount: null` means it has none, and only a plain amount is ever carried (never a strategy). Meta ad sets report it from `bid_amount`. It may carry `profileId` (contract 2.11.0), the connection-level profile the read ran under: CM360's user profile and the Amazon Ads profile, which those tools take beside the entity. Absent means the read-back names none; a consumer binds a send's `profileId` to it only when present.

## Server-Specific Notes

Platform quirks that are easy to forget live next to the code, in `packages/<server>/CLAUDE.md`. Claude Code loads that file when you work in the package; read it before changing the package's tools or clients.

| Package          | Notes cover                                                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dv360-mcp`      | Hard delete, archive-before-delete, duplicate landing non-running; the dynamic schema pattern                                                      |
| `ttd-mcp`        | REST + GraphQL only; bulk operations; sandbox-only `ttd_graphql_mutation_bulk`; sandbox mode                                                       |
| `linkedin-mcp`   | `/rest/` surface and uploads (#210), Rest.li 2.0 queries, targeting names, what is verified                                                        |
| `tiktok-mcp`     | Advertiser-ID header in HTTP mode, advertiser listing (app id + secret, #447), uploads, Upgraded Smart+ tools (legacy create path ends 2027-01-01) |
| `meta-mcp`       | Graph API v27 field lists, the v26/v27 targeting changes (#229, #378)                                                                              |
| `gads-mcp`       | `gads_duplicate_entity` (campaigns only, always `PAUSED`)                                                                                          |
| `cm360-mcp`      | `profileId` on every call, profile discovery, report schedules                                                                                     |
| `pinterest-mcp`  | `bookmark` pagination, video-only media upload, duplicate                                                                                          |
| `snapchat-mcp`   | Ad Squads, cursor pagination, duplicate                                                                                                            |
| `amazon-dsp-mcp` | Unified API entity surface (#234), reporting scope, LwA refresh-token auth                                                                         |
| `sa360-mcp`      | Read-only entity API; governed writes are effect-class: offline conversions and the report submit                                                  |

`dbm-mcp` and `msads-mcp` have no notes of this kind.

## Deployment & Infrastructure

- **Platform**: GCP Cloud Run (containerized)
- **Secrets**: GCP Secret Manager
- **IaC**: Terraform (`terraform/`)
- **CI/CD**: Cloud Build (`cloudbuild.yaml`)
- **Lifecycle**: every `registry.json` entry has `status` `experimental` or `stable`. Publish, Cloud Build, `deploy.sh`, `smoke-test.sh` and Terraform read stable servers only (`node scripts/fleet.mjs deployable`); an environment then runs only its tfvars' `connector_selection` (unset = every stable server; production must set it, `node scripts/fleet.mjs selected <tfvars>`); CI builds and tests every server. `pnpm new:server` creates an experimental read-only server, `pnpm promote:server` makes it stable (see [adding-a-new-server.md](docs/guides/adding-a-new-server.md))

```bash
# Test endpoints
curl -X POST http://localhost:<port>/mcp -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","method":"ping","id":1}'
curl http://localhost:<port>/health

# View logs
gcloud run services logs tail <server-name> --region=europe-west2
```

### Release Attestation and Verification

`pnpm run generate:manifests` boots each server and writes `dist/cesteral-manifest.json` for every package with governed tools (those carrying an `annotations.cesteral` block); the tag-triggered `release.yml` publishes to npm with build provenance. Each tool's `definitionHash` is a canonical SHA-256 from `@cesteral/contract-hash`, kept bit-identical with the downstream governance layer, so changing a governed tool's name, description or schema moves its hash. Each manifest entry also carries a `verification` status (`declared` by default) held in `packages/<pkg>/verification.json`, never in the tool annotation, and automatically demoted when the hash changes. Details: [docs/architecture/release-attestation.md](docs/architecture/release-attestation.md). Every tool's hash, governed or not, is also committed in `scripts/lib/tool-definition-hashes.snapshot.json` and ratcheted by `tool-definition-hashes.test.mjs`: a PR that changes a tool's definition regenerates it with `pnpm sync:tool-definition-hashes`, and a hash that moves in a PR that did not touch that tool means something upstream changed its wire schema: the SDK, Zod or the schema adapter, or a registry-derived enum (adding a server adds its key to the report-schedule tools' `platform` enum) (#242).

## Key Design Principles

1. **Separation of Concerns**: One server per ad platform
2. **Stateless**: No persistent state between requests
3. **Type Safety**: Zod for runtime, TypeScript for compile-time
4. **Observability**: OTEL traces + metrics, Pino structured logs, InteractionLogger for tool-call + tool-failure persistence. A W3C `traceparent` (with `tracestate`) in a `tools/call` request's `_meta` parents the tool span (SEP-414, #247); the transport's active span is kept as a link. `baggage` is deliberately not read, because it is caller-controlled
5. **Two eras on one endpoint, scale-out-safe**: a 2025-era request keeps the sessionful path (the factory authenticates and answers 404 for a session id this instance does not hold; the client initializes anew; follow-ups need routing to the instance holding the session). A 2026-07-28 request (per-request `_meta` envelope) is served statelessly by the SDK's `createMcpHandler`: no `Mcp-Session-Id`, services keyed on a hash of the credential fingerprint (`principalSessionKey`), `server/discover`, `-32022`/`-32020` as JSON-RPC 400. Never read a session id on a modern path; cross-call state needs an owner key, not a session. See [stateless-serving.md](docs/architecture/stateless-serving.md).
6. **Enforce requires a distributed jti store on hosted deploys**: decision-token replay protection (`consumeOnce`) is only cross-instance-safe with `FirestoreJtiStore`. When any governed write resolves to token mode `enforce` and the jti store in use gives no cross-process guarantee, `registerToolsFromDefinitions` **fails closed** on a hosted deployment (`K_SERVICE` set) or when `GOVERNANCE_JTI_STORE=firestore` is declared but never satisfied — an enforce posture that could double-execute a money-moving write must not start. Stdio / self-host (no `K_SERVICE`) keeps the in-memory store with a one-time warn; a deliberately single-instance Cloud Run can opt out with `GOVERNANCE_ALLOW_INMEMORY_JTI_UNDER_ENFORCE=true` (downgrades the error to a warn). Decision logic is the pure, tested `evaluateJtiStoreEnforcementSafety`.

The full rules — where the check runs, store resolution order, the Firestore provisioning, and why both halves of the configuration are required — are in [docs/architecture/governance-runtime.md](docs/architecture/governance-runtime.md).

## Subsystem Reference

Each of these has a CI ratchet or a runtime guarantee that a change can trip. Read the doc before changing the subsystem.

| Subsystem                                                 | Read it when                                                                                                                                                                                                  | Doc                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Server card operational envelope                          | Changing the card's `operational` block, retry or rate-limit behaviour, or `rollback.terminalOperations`. Rate limit and retry policy are derived from live code; only terminal operations are hand-declared. | [server-card-operational-envelope.md](docs/architecture/server-card-operational-envelope.md) |
| Untrusted-content marking (#204)                          | Adding or changing a tool. On a `per-response` server every tool must declare `untrustedContent` (or `NO_UNTRUSTED_CONTENT`), or CI fails.                                                                    | [untrusted-content-marking.md](docs/architecture/untrusted-content-marking.md)               |
| Platform-facts ledger (#202)                              | Bumping an API version, changing a rate-limit default, or relying on a new platform constraint. `platform-facts.json` must agree with the code, or `pnpm check:platform-facts` fails.                         | [platform-facts-ledger.md](docs/architecture/platform-facts-ledger.md)                       |
| Creative asset resolution (#363)                          | Changing an `*_upload_image` / `*_upload_video` tool, or how a governed creative push gets its bytes. `asset` is resolved only on a real execute, with the call's decision token.                             | [creative-asset-resolution.md](docs/architecture/creative-asset-resolution.md)               |
| Release attestation and verification (#203)               | Changing a governed tool's definition, or recording a live test.                                                                                                                                              | [release-attestation.md](docs/architecture/release-attestation.md)                           |
| Governance runtime                                        | Touching decision-token enforcement, the jti store, or hosted `enforce` configuration.                                                                                                                        | [governance-runtime.md](docs/architecture/governance-runtime.md)                             |
| Write outcome (#422)                                      | Adding `writeOutcomeVersion` to a write tool, or changing how a failed write is answered. A refusal needs evidence; anything else is `unknown`.                                                               | [write-outcome.md](docs/architecture/write-outcome.md)                                       |
| Destructive-op confirmation (MRTR, #244)                  | Touching `elicitation-helpers.ts`, `confirmation-rounds.ts`, `requestState`, where a tool confirms, or adding a destructive or terminal tool (`irreversible-confirmation.test.mjs`).                          | [confirmation-mrtr.md](docs/architecture/confirmation-mrtr.md)                               |
| Stateless serving (2026-07-28, #243)                      | Touching the transport factory's routing, the principal key, `report-csv://` ownership, or anything that reads a session id.                                                                                  | [stateless-serving.md](docs/architecture/stateless-serving.md)                               |
| HTTP transport security                                   | Touching Host/Origin checks, or sending server→client messages from a handler.                                                                                                                                | [http-transport-security.md](docs/architecture/http-transport-security.md)                   |
| Tool failure logging                                      | Changing what is logged on a tool failure, or redaction. Add redaction patterns to `secret-redaction.ts` only.                                                                                                | [tool-failure-logging.md](docs/architecture/tool-failure-logging.md)                         |
| Report CSV spill                                          | Changing `download_report` tools or the `REPORT_SPILL_*` settings.                                                                                                                                            | [report-csv-spill.md](docs/architecture/report-csv-spill.md)                                 |
| Tool-search ranking and cross-server routing evals (#205) | Editing any tool's name, title or description, or reordering `allTools`.                                                                                                                                      | [evals.md](docs/architecture/evals.md)                                                       |
| Tool annotation hints (#235, #248)                        | Adding a write tool or changing any of its four MCP hints. A new write tool must be classified in `scripts/lib/tool-hint-rules.mjs`, or `tool-hints.test.mjs` fails.                                          | [tool-hints.md](docs/architecture/tool-hints.md)                                             |

## Wire-Request Coverage (#236)

A write tool (`readOnlyHint: false`) needs a wire-request test, not just a mocked unit test. Each package's `tests/**/*wire*.test.ts` calls the tool's `*Logic` with only `fetch` stubbed and asserts the exact upstream method, URL and body against a vendor source cited in a `// basis:` comment. `scripts/lib/wire-request-coverage.test.mjs` boots every server and fails if a write tool's `*Logic` is never called (or its name never appears as a string literal; comments do not count) in a basis-citing wire test of its own package. Every write tool on all 13 servers is covered, so `wire-request-coverage-allowlist.json` lists no gaps; an entry added there needs a reason, and the list may only shrink: an entry that is now covered, no longer a write, or gone fails too.

## Shared Test Suites

The tests every server repeats (schema-size guard, the cross-server contract, the server card against `registry.json`) are parameterised suites in `@cesteral/shared/testkit`: `describeSchemaSizeGuard`, `describeCrossServerContract`, `describeServerCard`. A server's `tests/schema-size.test.ts`, `tests/cross-server-contract.test.ts` and `tests/integration/server-card.test.ts` are one call each; what genuinely differs (required tools, destructive pins, terminal operations, platform config) is a parameter, and a server-only check stays a local test beside the call. Change a fleet-wide check in the suite, never in a server's copy. The testkit imports `vitest`, so it is a test-only entry: nothing else in `@cesteral/shared` may import it, and `vitest` stays a devDependency (an optional peer of shared).

## Root Scripts Suite: Don't Boot Servers Per Test File

`pnpm run test:scripts` (`vitest.config.scripts.ts`) boots every server once in vitest's `globalSetup` and hands what each advertises (`tools/list`, serverInfo, prompts and their rendered text, resources) to every test file. A suite that only needs that reads it with `toolsOf(pkg)` / `serverSnapshot(pkg)` from `scripts/lib/fleet-snapshot-inject.mjs`; it must not call `withServerClient` itself, because each test file is its own worker and pays a cold import of the server's whole dist graph per boot (316 boots per run before the snapshot, and the flakes under load that came with them). Boot your own only to drive a server or compare a fresh boot, and say why in `scripts/README.md`.

## TypeScript Build Issues

If you encounter "The inferred type cannot be named" errors, add explicit return type annotations:

```typescript
export function createTransportEntrypoints<TConfig extends TransportFactoryAppConfig>(
  buildPlatformConfig: (config: TConfig, logger: Logger) => TransportFactoryConfig
): TransportEntrypoints<TConfig> { ... }
```
