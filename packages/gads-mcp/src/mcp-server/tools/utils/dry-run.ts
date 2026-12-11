// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Dry-run helpers for the Google Ads `update_entity` tool. R2-U3 wiring.
 *
 * Google Ads exposes a NATIVE validate-only path: the `:mutate` endpoint
 * accepts `validateOnly: true`, which runs the platform's own server-side
 * validation of the mutation with no side effects. The dry-run wraps that —
 * so the validation axis is genuinely platform-validated, not symbolic:
 *
 * - **Validation** calls `GAdsService.validateEntity` (native `validateOnly`).
 *   `validationSource: "native_validator"`.
 * - **Expected post-state** is symbolic: the native validate call does not
 *   echo back the simulated entity, so the expected state is computed by
 *   reading the current entity through the read partner and overlaying the
 *   masked patch fields. `expectedStateSource: "server_symbolic_apply"`.
 */

import { assertGovernedDryRunResult } from "@cesteral/shared";
import type {
  DispatchedCapability,
  DryRunResult,
  DryRunValidationError,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";
import {
  buildGAdsSnapshot,
  captureGAdsSnapshot,
  ENTITY_KIND_MAP,
  linkedCampaignBudget,
  readReferencedCampaignBudget,
  resolveGAdsCurrency,
  unwrapResource,
  type GAdsServiceLike,
} from "./capture-snapshot.js";

export type { GAdsServiceLike };

/**
 * Service surface the dry-run needs: the native `validateEntity` (validateOnly)
 * call plus the read partner's `getEntity`. `GAdsService` satisfies this
 * structurally.
 */
export interface GAdsDryRunServiceLike extends GAdsServiceLike {
  validateEntity?: (
    entityType: any,
    customerId: string,
    data: Record<string, unknown>,
    mode: "create" | "update" | "remove",
    entityId?: string,
    updateMask?: string,
    context?: RequestContext
  ) => Promise<{
    valid: boolean;
    errors?: string[];
    issues?: Array<{ field: string; message: string }>;
  }>;
  /** Native validateOnly of a campaign created with a new budget (duplicate). */
  validateCampaignWithNewBudget?: (
    customerId: string,
    budget: Record<string, unknown>,
    campaign: Record<string, unknown>,
    context?: RequestContext
  ) => Promise<{
    valid: boolean;
    errors?: string[];
    issues?: Array<{ field: string; message: string }>;
  }>;
}

/**
 * A failed validateOnly verdict as dry-run validation errors: one per Google
 * Ads error, with `field` the failing field as a path into the call's `data`
 * (Google's snake_case path in the payload's camelCase), when Google names one.
 */
function verdictErrors(
  verdict: { errors?: string[]; issues?: Array<{ field: string; message: string }> },
  fallback: string
): DryRunValidationError[] {
  if (verdict.issues && verdict.issues.length > 0) {
    return verdict.issues.map(({ field, message }) => ({
      code: "GOOGLE_ADS_VALIDATION",
      message,
      ...(field
        ? { field: `data.${field.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase())}` }
        : {}),
    }));
  }
  return (verdict.errors && verdict.errors.length > 0 ? verdict.errors : [fallback]).map(
    (message) => ({ code: "GOOGLE_ADS_VALIDATION", message })
  );
}

function maskFieldsOf(updateMask: string): string[] {
  return updateMask
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

/**
 * Symbolic apply: overlay the fields named in `updateMask` from `data` onto a
 * clone of `preState`, then normalize. Pure (no I/O). Used by the testkit's
 * `assertContract` against fixture pairs and mirrors what the dry-run handler
 * does in-tool. Google Ads update payloads are flat, so each `updateMask`
 * entry is a top-level field name.
 */
export function applyGAdsPatch(
  entityType: string,
  customerId: string,
  entityId: string,
  preState: Record<string, unknown>,
  data: Record<string, unknown>,
  updateMask: string,
  currency: string,
  linkedBudget?: Record<string, unknown>
): NormalizedEntitySnapshot | undefined {
  const applied: Record<string, any> = structuredClone(preState);
  const maskFields = maskFieldsOf(updateMask);
  for (const field of maskFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      applied[field] = (data as Record<string, any>)[field];
    }
  }
  const snapshot = buildGAdsSnapshot(
    entityType,
    customerId,
    entityId,
    applied,
    currency,
    linkedBudget
  );
  return snapshot ?? undefined;
}

/**
 * Resolve the concrete `(operation, entityKind)` a `gads_update_entity` call
 * dispatches to, from its `data` payload. The tool is a multi-operation
 * dispatcher; governance requires every response to name the capability the
 * call exercised. Pure (no I/O).
 */
export function resolveGAdsDispatchedCapability(
  entityType: string,
  data: Record<string, unknown>
): DispatchedCapability {
  const status = typeof data.status === "string" ? data.status : undefined;
  let operation: string;
  if (status === "ENABLED") {
    operation = "resume";
  } else if (status === "PAUSED") {
    operation = "pause";
  } else if (status) {
    // REMOVED and any other status transition.
    operation = "update_status";
  } else if ("amountMicros" in data) {
    // Budget lives on the campaignBudget entity (`amountMicros`).
    operation = "update_budget";
  } else {
    operation = "update";
  }
  return {
    operation,
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] || entityType || "unknown",
  };
}

/**
 * Resolve the `(operation, entityKind)` for a `gads_remove_entity` call.
 * Out-of-scope types (ad, keyword) resolve to `canonicalEntityKind: null` —
 * still token-gated under enforce, no canonical snapshot. Pure.
 */
export function resolveGAdsRemoveCapability(entityType: string): DispatchedCapability {
  return {
    operation: "delete",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface GAdsRemoveDryRunArgs {
  entityType: string;
  customerId: string;
  entityId: string;
}

/**
 * Dry-run for `gads_remove_entity`. Validation is NATIVE — Google Ads `:mutate`
 * with `validateOnly: true` on a `remove` operation, so platform-side rejections
 * (e.g. removing an entity that cannot be removed) are caught in the dry-run
 * rather than surfacing only on execute. Expected post-state is symbolic: the
 * current entity with canonical status `deleted` (Google Ads `REMOVED`).
 *
 * A failed validate *verdict* is a normal dry-run result; a *thrown* validate
 * call propagates (governed dry-run must never report validationSource "none").
 */
export async function runGAdsRemoveDryRun(
  args: GAdsRemoveDryRunArgs,
  gadsService: GAdsDryRunServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  // ── Validation: native Google Ads validateOnly on a remove operation ──
  let validationErrors: DryRunValidationError[] = [];
  let validationSource: DryRunResult["validationSource"] = "none";
  if (gadsService.validateEntity) {
    const verdict = await gadsService.validateEntity(
      args.entityType,
      args.customerId,
      {},
      "remove",
      args.entityId,
      undefined,
      context
    );
    validationSource = "native_validator";
    if (!verdict.valid) {
      validationErrors = verdictErrors(verdict, "Google Ads rejected the removal");
    }
  }

  // ── Expected post-state: symbolic (entity with canonical status `deleted`) ──
  const before = await captureGAdsSnapshot(
    gadsService,
    args.entityType,
    args.customerId,
    args.entityId,
    context
  );
  const expectedPostState: NormalizedEntitySnapshot | undefined = before
    ? { ...before, status: { canonical: "deleted", platformRaw: "REMOVED" } }
    : undefined;

  // Out-of-scope kinds are token-gated but NOT snapshot-governed (plan
  // §Template A): they legitimately resolve canonicalEntityKind: null and emit
  // no canonical snapshot — on dry-run as well as execute. The in-scope
  // simulation guard (`assertGovernedDryRunResult`) must therefore be skipped
  // for them; applying it would fail an honest no-snapshot result.
  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && (!inScope || expectedPostState !== undefined),
    validationErrors,
    validationSource,
    expectedStateSource: expectedPostState ? "server_symbolic_apply" : "none",
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return inScope ? assertGovernedDryRunResult(result, "gads_remove_entity") : result;
}

/**
 * Resolve the `(operation, entityKind)` for a `gads_create_entity` call.
 * Out-of-scope types (ad, keyword) resolve to `canonicalEntityKind: null`. Pure.
 */
export function resolveGAdsCreateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "create",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface GAdsCreateDryRunArgs {
  entityType: string;
  customerId: string;
  data: Record<string, unknown>;
}

export function resolveGAdsDuplicateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "duplicate",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

/**
 * Symbolic dry-run for `gads_duplicate_entity`. The caller has already read the
 * source and projected it to a create payload (`data`); this validates that
 * payload with Google Ads' native `validateOnly` mutate and projects the copy
 * as the expected post-state. Duplicate has no `before`. Same two-axis model as
 * the create dry-run — only the governed tool name differs.
 */
export async function runGAdsDuplicateDryRun(
  args: GAdsCreateDryRunArgs & {
    /**
     * The new budget the copy is created with (the source's is not explicitly
     * shared). Validated with the campaign in one validateOnly
     * `googleAds:mutate`, and the expected post-state's budget.
     */
    newBudget?: Record<string, unknown>;
  },
  gadsService: GAdsDryRunServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  let validationErrors: DryRunValidationError[] = [];
  let validationSource: DryRunResult["validationSource"] = "none";
  const validate = args.newBudget
    ? gadsService.validateCampaignWithNewBudget &&
      ((ctx: RequestContext) =>
        gadsService.validateCampaignWithNewBudget!(
          args.customerId,
          args.newBudget!,
          args.data,
          ctx
        ))
    : gadsService.validateEntity &&
      ((ctx: RequestContext) =>
        gadsService.validateEntity!(
          args.entityType,
          args.customerId,
          args.data,
          "create",
          undefined,
          undefined,
          ctx
        ));
  if (validate) {
    const verdict = await validate(context);
    validationSource = "native_validator";
    if (!verdict.valid) {
      validationErrors = verdictErrors(verdict, "Google Ads rejected the duplication");
    }
  }

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[args.entityType]) {
    const currency = await resolveGAdsCurrency(gadsService, args.customerId, context);
    // A campaign's budget is the new budget created with it, or the existing
    // budget `data.campaignBudget` names; unresolvable means unknown (null),
    // never invented.
    const linkedBudget =
      args.entityType !== "campaign"
        ? undefined
        : (args.newBudget ??
          (await readReferencedCampaignBudget(gadsService, args.customerId, args.data, context)));
    const snapshot = buildGAdsSnapshot(
      args.entityType,
      args.customerId,
      "",
      args.data,
      currency,
      linkedBudget
    );
    if (snapshot) {
      expectedPostState = snapshot;
      expectedStateSource = "server_symbolic_apply";
    }
  }

  return assertGovernedDryRunResult(
    {
      wouldSucceed: validationErrors.length === 0 && expectedPostState !== undefined,
      validationErrors,
      validationSource,
      expectedStateSource,
      ...(expectedPostState ? { expectedPostState } : {}),
    },
    "gads_duplicate_entity"
  );
}

/**
 * Dry-run for `gads_create_entity`. Validation is NATIVE — `:mutate` with
 * `validateOnly: true` on a create operation. Expected post-state is symbolic:
 * the `data` payload normalized via `buildGAdsSnapshot` (no pre-state; the
 * server assigns the ID on execute, so `platformEntityId` is empty).
 */
export async function runGAdsCreateDryRun(
  args: GAdsCreateDryRunArgs,
  gadsService: GAdsDryRunServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  let validationErrors: DryRunValidationError[] = [];
  let validationSource: DryRunResult["validationSource"] = "none";
  if (gadsService.validateEntity) {
    const verdict = await gadsService.validateEntity(
      args.entityType,
      args.customerId,
      args.data,
      "create",
      undefined,
      undefined,
      context
    );
    validationSource = "native_validator";
    if (!verdict.valid) {
      validationErrors = verdictErrors(verdict, "Google Ads rejected the creation");
    }
  }

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[args.entityType]) {
    const currency = await resolveGAdsCurrency(gadsService, args.customerId, context);
    // A campaign's budget is the existing budget `data.campaignBudget` names;
    // unresolvable means unknown (null), never invented.
    const linkedBudget =
      args.entityType === "campaign"
        ? await readReferencedCampaignBudget(gadsService, args.customerId, args.data, context)
        : undefined;
    const snapshot = buildGAdsSnapshot(
      args.entityType,
      args.customerId,
      "",
      args.data,
      currency,
      linkedBudget
    );
    if (snapshot) {
      expectedPostState = snapshot;
      expectedStateSource = "server_symbolic_apply";
    }
  }

  // Out-of-scope kinds (ad, keyword, asset) are token-gated but not
  // snapshot-governed: they honestly produce no expected post-state, so the
  // in-scope simulation guard is skipped for them (as in the remove dry run)
  // and the native validateOnly verdict alone decides wouldSucceed.
  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && (!inScope || expectedPostState !== undefined),
    validationErrors,
    validationSource,
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return inScope ? assertGovernedDryRunResult(result, "gads_create_entity") : result;
}

export interface GAdsDryRunArgs {
  entityType: string;
  customerId: string;
  entityId: string;
  data: Record<string, unknown>;
  updateMask: string;
}

export async function runGAdsUpdateDryRun(
  input: GAdsDryRunArgs,
  gadsService: GAdsDryRunServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  // ── Validation: native Google Ads `validateOnly` on the :mutate endpoint ──
  // A failed validateOnly *verdict* (`{ valid: false }`) is a normal, contract-
  // honoring dry-run result. A *thrown* validateOnly call (network / auth /
  // rate limit) means validation could not run at all — it propagates, failing
  // the call, because a governed dry-run must never report validationSource
  // "none" (see assertGovernedDryRunResult below).
  let validationErrors: DryRunValidationError[] = [];
  let validationSource: DryRunResult["validationSource"] = "none";
  if (gadsService.validateEntity) {
    const verdict = await gadsService.validateEntity(
      input.entityType,
      input.customerId,
      input.data,
      "update",
      input.entityId,
      input.updateMask,
      context
    );
    validationSource = "native_validator";
    if (!verdict.valid) {
      validationErrors = verdictErrors(verdict, "Google Ads rejected the mutation");
    }
  }

  // ── Expected post-state: symbolic apply over the read-partner snapshot ──
  // A read failure propagates for the same reason.
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[input.entityType] && gadsService.getEntity) {
    const row = (await gadsService.getEntity(
      input.entityType,
      input.customerId,
      input.entityId,
      context
    )) as Record<string, unknown> | undefined;
    if (row && typeof row === "object") {
      const resource = unwrapResource(input.entityType, row);
      if (resource) {
        // A campaign's budget: the one it references now, or, when the patch
        // moves it to another budget, that budget (unknown if unreadable).
        const movesBudget =
          input.entityType === "campaign" &&
          maskFieldsOf(input.updateMask).includes("campaignBudget") &&
          Object.prototype.hasOwnProperty.call(input.data, "campaignBudget");
        const linkedBudget = movesBudget
          ? await readReferencedCampaignBudget(gadsService, input.customerId, input.data, context)
          : linkedCampaignBudget(input.entityType, row);
        const snapshot = applyGAdsPatch(
          input.entityType,
          input.customerId,
          input.entityId,
          resource,
          input.data,
          input.updateMask,
          await resolveGAdsCurrency(gadsService, input.customerId, context),
          linkedBudget
        );
        if (snapshot) {
          expectedPostState = snapshot;
          expectedStateSource = "server_symbolic_apply";
        }
      }
    }
  }

  // Out-of-scope kinds (ad, keyword) emit no snapshot; skip the in-scope guard.
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0,
    validationErrors,
    validationSource,
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return ENTITY_KIND_MAP[input.entityType]
    ? assertGovernedDryRunResult(result, "gads_update_entity")
    : result;
}
