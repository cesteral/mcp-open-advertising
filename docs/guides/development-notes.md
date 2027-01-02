# Development, testing and deployment notes

Moved out of [CLAUDE.md](../../CLAUDE.md) with the wording unchanged. These are rules, not background: follow them when you work in this area.

## Deployment & Infrastructure

- **Platform**: GCP Cloud Run (containerized)
- **Secrets**: GCP Secret Manager
- **IaC**: Terraform (`terraform/`)
- **CI/CD**: Cloud Build (`cloudbuild.yaml`)
- **Lifecycle**: every `registry.json` entry has `status` `experimental` or `stable`. Publish, Cloud Build, `deploy.sh`, `smoke-test.sh` and Terraform read stable servers only (`node scripts/fleet.mjs deployable`); an environment then runs only its tfvars' `connector_selection` (unset = every stable server; production must set it, `node scripts/fleet.mjs selected <tfvars>`); CI builds and tests every server. `pnpm new:server` creates an experimental read-only server, `pnpm promote:server` makes it stable (see [adding-a-new-server.md](adding-a-new-server.md))

```bash
# Test endpoints
curl -X POST http://localhost:<port>/mcp -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","method":"ping","id":1}'
curl http://localhost:<port>/health

# View logs
gcloud run services logs tail <server-name> --region=europe-west2
```

### Release Attestation and Verification

`pnpm run generate:manifests` boots each server and writes `dist/cesteral-manifest.json` for every package with governed tools (those carrying an `annotations.cesteral` block); the tag-triggered `release.yml` publishes to npm with build provenance. Each tool's `definitionHash` is a canonical SHA-256 from `@cesteral/contract-hash`, kept bit-identical with the downstream governance layer, so changing a governed tool's name, description or schema moves its hash. Each manifest entry also carries a `verification` status (`declared` by default) held in `packages/<pkg>/verification.json`, never in the tool annotation, and automatically demoted when the hash changes. Details: [docs/architecture/release-attestation.md](../architecture/release-attestation.md). Every tool's hash, governed or not, is also committed in `scripts/lib/tool-definition-hashes.snapshot.json` and ratcheted by `tool-definition-hashes.test.mjs`: a PR that changes a tool's definition regenerates it with `pnpm sync:tool-definition-hashes`, and a hash that moves in a PR that did not touch that tool means something upstream changed its wire schema: the SDK, Zod or the schema adapter, or a registry-derived enum (adding a server adds its key to the report-schedule tools' `platform` enum) (#242).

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
