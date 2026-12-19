# @cesteral/contract-schema

The canonical **governance-contract surface** for the Cesteral MCP ecosystem —
the single source of truth shared by the MCP servers in this repository and
the downstream governance layer (Cesteral Intelligence).

Where `@cesteral/contract-hash` owns _how a tool definition is hashed_, this
package owns _the shape of what gets governed_:

- **Tool annotations** — the `cesteral.*` namespace, in two deliberately
  different-strictness faces:
  - **Authoring types** (`CesteralToolAnnotations`, `CesteralEntityWriteToolAnnotations`,
    …) — the strict contract MCP-server authors write against with `satisfies`.
  - **Validation schema** (`cesteralAnnotationSchema`, `parseCesteralAnnotation`)
    — the loose shape governance parses untrusted tool lists with, so it can
    apply contract-promise checks (`requiresValidation`, …) as specific
    admission reason codes rather than a generic parse failure.
- **Validation-only controls** — `validationOnlyControls` on a write annotation
  (2.7.0): switches the tool passes through to the platform that ask it to check
  the write and not make it (Meta's `execution_options: ["validate_only"]`),
  each by its path in the arguments (`"*"` = every array element) and, for a
  list, the value that turns it on. `validationOnlyControlIsOn` is the reference
  reading; a governance consumer refuses a call that turns one on.
- **Canonical enums** — `CESTERAL_WRITE_OPERATIONS` / `writeOperationSchema`
  and `canonicalEntityKindSchema` / `CanonicalEntityKind`.
- **`contractId` derivation** — `deriveContractId`, `safeDeriveContractId`,
  `slugSchema`.
- **Governed response shapes** — `dryRunResultSchema`,
  `normalizedEntitySnapshotSchema` (2.10.0 adds the optional `bid`, 2.11.0 the optional `profileId`),
  `dispatchedCapabilitySchema`, `effectDryRunResultSchema`, and their TS mirrors.
  `nativeEffectDryRunResultSchema` / `NativeEffectDryRunResult` (2.9.0) is an
  opt-in superset of `effectDryRunResultSchema` for an effect write whose dry
  run asks the platform to validate the exact request (Google Ads
  `validateOnly`): `validationSource` may also be `native_validator`, emitted
  only when the platform returned a verdict. A tool still answers `symbolic`
  when its own checks refuse the input first. `effectDryRunResultSchema` is
  unchanged, so a reader parsing such a tool's `dryRun` with it reads a native
  verdict as malformed; parse with the new schema.
- **Per-row changed values** (2.12.0) — `changedValueSchema`,
  `rowChangedValuesShape` and `bulkProjectedRowSchema`: how a bulk or bid-adjust
  row reports `{ field, previous, new }`, on a real write's `results[]` and on a
  dry run's `projectedRows[]` (the servers publish these exact schemas, through
  `@cesteral/shared`). Readers parse a whole response with `bulkDryRunRowsSchema`
  (`projectedRows`, absent on a connector that has not adopted it) and
  `bulkAppliedRowsSchema` (`results[]`, with `index` where the tool carries it).
  A row with no `changed` failed or was not read: never treat it as applied.
- **Write outcome** — `writeOutcomeSchema` / `WRITE_OUTCOME_VERSION`: whether a
  write was applied, refused with evidence, or is unknown. `writeOutcomeSchema` is
  the shape a tool advertises in its `outputSchema` (unchanged since 2.4.0);
  `writeOutcomeReaderSchema` (2.8.0) is what a reader parses an outcome with. It
  adds `upstream_envelope_rejection` evidence: a 2xx answer carrying the
  platform's own error code (TikTok answers most errors as HTTP 200). A reader
  still on `writeOutcomeSchema` reads that form as malformed, so as `unknown`.
- **Release attestation manifest** — `cesteralManifestSchema`. An entry may carry an
  optional `hashAlg` naming the canonicalization its `definitionHash` was computed under
  (`HASH_ALGS` / `hashAlgSchema`; absent means `cesteral-c14n-v1`). The algorithms live in
  `@cesteral/contract-hash`; this package owns only the names.

```ts
import {
  parseCesteralAnnotation,
  deriveContractId,
  cesteralManifestSchema,
} from "@cesteral/contract-schema";

const parsed = parseCesteralAnnotation(tool.annotations?.cesteral);
if (parsed.success) {
  // parsed.data.contractId === deriveContractId(slug, slug, version)
}
```

Each TS authoring type and its Zod validation mirror are pinned together by
the package's type-tests — the two faces cannot silently drift, and any value
satisfying an authoring type is guaranteed to parse under the schema.

`CROSS_REPO_ANNOTATION_PARITY_GOLDEN` and `CROSS_REPO_WRITE_PROMISE_REJECTION_VECTORS`
pin the schema's accept/reject behaviour, so the governance layer can check that
the version it installed parses annotations exactly as this one does.

The package ships ESM and CommonJS builds, and takes `zod` (3.25+ or 4) as a peer
dependency.
