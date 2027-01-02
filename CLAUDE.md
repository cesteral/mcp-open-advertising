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

One file per tool in `src/mcp-server/tools/definitions/`, registered through `tools/definitions/index.ts`; each server's `mcp-server/server.ts` holds only its data and calls `createPlatformMcpServer()`. Full rules: [server and tool patterns](docs/architecture/server-patterns.md). Read them before changing tools, prompts, resources, `server.ts`, services or API clients. In short:

- A tool's input schema is a `z.object`, never a top-level union.
- A write tool refuses a free-form payload that names another target than its arguments.
- An id argument must be in its platform's id form.
- Fleet-wide prompts come only from `@cesteral/shared`; every resource URI is namespaced by the server's tool prefix.
- A tool that touches an account is never added to `ACCOUNT_LISTING_TOOLS`: that list bypasses the account allowlist.
- The fleet is on Zod 4. Auth adapters live in each server package, never in `shared`.

## Auth, snapshots and money

- Read [auth mode configuration](docs/architecture/auth-modes.md) before touching authentication, sessions, account selection, cache hints, server cards, server-to-client messages or Host and Origin checks.
- Read [entity snapshots and parents](docs/architecture/entity-snapshots.md) before touching a read partner or a snapshot. Never default a currency to `USD` (unknown is `XXX`; the one documented exception is an Amazon DSP create payload), and absent `parents` means unknown, never "none".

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

## Testing, releases and deployment

Read [development, testing and deployment notes](docs/guides/development-notes.md). In short: a write tool needs a wire-request test; change a fleet-wide check in `@cesteral/shared/testkit`, never in one server's copy; a suite in the root scripts tests must not boot servers just to read what they advertise; a changed tool definition needs `pnpm sync:tool-definition-hashes`.
