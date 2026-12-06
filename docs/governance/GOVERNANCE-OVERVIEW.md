# Governance Overview

This directory defines governance standards for MCP workflows and telemetry across all platform packages in this monorepo.

## Scope

- Applies to every server package under `packages/` (the fleet is listed in the server matrix in [README.md](../../README.md)) and any future platform package.
- Covers how workflow contracts are updated and validated.
- Covers telemetry requirements for observability.

## Governance Documents

- [telemetry-governance.md](telemetry-governance.md) — the tool span and metric contract every server emits
- [decision-token-rollout-and-rotation.md](decision-token-rollout-and-rotation.md) — decision-token modes, rollout and secret rotation
- [adding-a-new-server.md](../guides/adding-a-new-server.md)
- [platform-mapping.md](../guides/platform-mapping.md)

## Operating Model

1. Route changes through risk-based approval (see Change Classes below).
2. Deploy changes with monitoring and rollback criteria.
3. Measure impact and keep or roll back.

## Ownership

- Shared platform maintainers own shared interfaces and validation gates.
- Package owners own package-level prompt/resource/tool fidelity.

## Change Classes

- Low risk: wording/order refinements in prompts and docs.
- Medium risk: new prompts/resources or non-breaking tool changes.
- High risk: breaking tool changes, resource URI renames, removals.

## Required CI Gates

- `.github/workflows/ci.yml` on every pull request; run it locally with `pnpm ci:local`

## New Platform Rule

Every new platform package must add:

- Platform entry in `docs/guides/platform-mapping.md`
- MCP prompts for core workflows
- MCP resources for entity schemas and examples

To be **governed** (required for any management server), it must also:

- Carry a `cesteral` annotation block on every write tool (`entity` or `effect`), and a `kind: "read"` block on each entity write's `readPartner` read tool — see [`adding-a-new-server.md`, Implementing the write tools](../guides/adding-a-new-server.md#implementing-the-write-tools)
- Register the package in `registry.json` (the manifest-discovery source of truth)
- Produce a `dist/cesteral-manifest.json` via `pnpm run generate:manifests` (blesses each governed tool's `definitionHash`)

A management server whose write tools omit the `cesteral` block ships no attestation manifest and cannot be admitted or token-enforced by the governance layer. The decision-token lifecycle is documented in `docs/governance/decision-token-rollout-and-rotation.md`.
