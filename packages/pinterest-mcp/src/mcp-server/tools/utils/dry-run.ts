// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Dry-run helpers for the Pinterest `update_entity` tool. R4-U4 wiring.
 *
 * Pinterest exposes NO native validate / preview / draft mode for entity
 * mutations — campaign / ad-group / ad updates are plain PATCH endpoints, and
 * `/v5/ad_accounts/{id}/ad_previews` (`ad_previews/create`) is a creative-render
 * preview, not a mutation simulator. So both axes here are SYMBOLIC:
 *
 * - **Validation** runs a small set of business rules (status enum, budget
 *   non-negativity) against the requested patch. `validationSource: "symbolic"`.
 * - **Expected post-state** reads the current entity through the read partner
 *   and shallow-merges the patch (Pinterest PATCH overlays provided fields),
 *   then normalizes. `expectedStateSource: "server_symbolic_apply"`.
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
  buildPinterestSnapshot,
  resolvePinterestCurrency,
  ENTITY_KIND_MAP,
  type PinterestServiceLike,
} from "./capture-snapshot.js";
import { buildPinterestDuplicateCopy } from "./duplicate-copy.js";
import type { PinterestEntityType } from "./entity-mapping.js";

export type { PinterestServiceLike };

const VALID_STATUSES = ["ACTIVE", "PAUSED", "ARCHIVED", "DRAFT", "DELETED_DRAFT"];

/** Budget field names that carry a micro-currency amount, by entity kind. */
const BUDGET_FIELDS = [
  "daily_spend_cap",
  "lifetime_spend_cap",
  "budget_in_micro_currency",
] as const;

/** Symbolic validation of the requested patch. Pure (no I/O). */
export function symbolicValidate(data: Record<string, unknown>): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];

  if ("status" in data) {
    const status = data.status;
    if (typeof status !== "string" || !VALID_STATUSES.includes(status)) {
      errors.push({
        code: "INVALID_STATUS",
        message: `status must be one of ${VALID_STATUSES.join(", ")} — got ${String(status)}`,
        field: "data.status",
      });
    }
  }

  for (const field of BUDGET_FIELDS) {
    if (field in data && data[field] != null) {
      const raw = data[field];
      const n = typeof raw === "string" ? Number(raw) : Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        errors.push({
          code: "INVALID_BUDGET",
          message: `${field} must be a non-negative number (micro-currency)`,
          field: `data.${field}`,
        });
      }
    }
  }

  return errors;
}

/**
 * Symbolic apply: shallow-merge `data` into `preState`, then normalize. Pure
 * (no I/O). Used by the testkit's `assertContract` against fixture pairs and
 * mirrors what the dry-run handler does in-tool.
 */
export function applyPinterestPatch(
  entityType: string,
  entityId: string,
  preState: Record<string, unknown>,
  data: Record<string, unknown>,
  currency: string = "USD"
): NormalizedEntitySnapshot | undefined {
  const snapshot = buildPinterestSnapshot(entityType, entityId, preState, data, currency);
  return snapshot ?? undefined;
}

/**
 * Resolve the concrete `(operation, entityKind)` a `pinterest_update_entity`
 * call dispatches to, from its `data` payload. The tool is a multi-operation
 * dispatcher; governance requires every response to name the capability the
 * call exercised. Pure (no I/O).
 */
export function resolvePinterestDispatchedCapability(
  entityType: string,
  data: Record<string, unknown>
): DispatchedCapability {
  const status = typeof data.status === "string" ? data.status : undefined;
  let operation: string;
  if (status === "ACTIVE") {
    operation = "resume";
  } else if (status === "PAUSED") {
    operation = "pause";
  } else if (status) {
    // ARCHIVED, DRAFT, DELETED_DRAFT and any other status transition.
    operation = "update_status";
  } else if (BUDGET_FIELDS.some((field) => field in data)) {
    operation = "update_budget";
  } else {
    operation = "update";
  }
  return {
    operation,
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] || entityType || "unknown",
  };
}

/** Resolve `(operation, entityKind)` for a `pinterest_create_entity` call. Pure. */
export function resolvePinterestCreateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "create",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface PinterestCreateDryRunArgs {
  entityType: string;
  /** The ad account the entity would be created in: its currency labels the budget. */
  adAccountId: string;
  data: Record<string, unknown>;
}

/**
 * Symbolic dry-run for `pinterest_create_entity`. No pre-state; the expected
 * post-state is the would-be-created entity (the `data` payload normalized,
 * empty pre-state). `platformEntityId` is empty — assigned by the server.
 */
export async function runPinterestCreateDryRun(
  args: PinterestCreateDryRunArgs,
  service: PinterestServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors = symbolicValidate(args.data);
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[args.entityType]) {
    const currency = await resolvePinterestCurrency(
      service,
      args.entityType,
      args.data,
      args.adAccountId,
      context
    );
    const snapshot = buildPinterestSnapshot(args.entityType, "", {}, args.data, currency);
    if (snapshot) {
      expectedPostState = snapshot;
      expectedStateSource = "server_symbolic_apply";
    }
  }
  // Out-of-scope kinds are token-gated but NOT snapshot-governed (plan
  // §Template A): they legitimately resolve canonicalEntityKind: null and emit
  // no canonical snapshot — on dry-run as well as execute. The in-scope
  // simulation guard (`assertGovernedDryRunResult`) must therefore be skipped
  // for them; applying it would fail an honest no-snapshot result.
  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && (!inScope || expectedPostState !== undefined),
    validationErrors,
    validationSource: "symbolic",
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return inScope ? assertGovernedDryRunResult(result, "pinterest_create_entity") : result;
}

export interface PinterestDryRunArgs {
  entityType: string;
  adAccountId: string;
  entityId: string;
  data: Record<string, unknown>;
}

export async function runPinterestUpdateDryRun(
  input: PinterestDryRunArgs,
  service: PinterestServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors = symbolicValidate(input.data);

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  // A read failure propagates: a governed dry-run that cannot simulate must
  // fail the call (see assertGovernedDryRunResult below), not swallow the
  // error and return an incomplete payload the governance layer would reject.
  if (ENTITY_KIND_MAP[input.entityType] && service.getEntity) {
    const current = (await service.getEntity(
      input.entityType,
      { adAccountId: input.adAccountId },
      input.entityId,
      context
    )) as Record<string, unknown> | undefined;
    if (current && typeof current === "object") {
      const currency = await resolvePinterestCurrency(
        service,
        input.entityType,
        { ...current, ...input.data },
        input.adAccountId,
        context
      );
      const snapshot = buildPinterestSnapshot(
        input.entityType,
        input.entityId,
        current,
        input.data,
        currency
      );
      if (snapshot) {
        expectedPostState = snapshot;
        expectedStateSource = "server_symbolic_apply";
      }
    }
  }

  return assertGovernedDryRunResult(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedStateSource,
      ...(expectedPostState ? { expectedPostState } : {}),
    },
    "pinterest_update_entity"
  );
}

/**
 * Resolve the `(duplicate, entityKind)` for a `pinterest_duplicate_entity`
 * call. Out-of-scope types resolve to `canonicalEntityKind: null` —
 * token-gated, no canonical snapshot. Pure.
 */
export function resolvePinterestDuplicateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "duplicate",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface PinterestDuplicateDryRunArgs {
  entityType: string;
  adAccountId: string;
  /** ID of the SOURCE entity being duplicated. */
  entityId: string;
  /** Copy overrides forwarded to the create call. A `status` here is ignored: copies are created PAUSED. */
  options?: Record<string, unknown>;
}

/**
 * Symbolic dry-run for `pinterest_duplicate_entity`. The copy does not exist
 * yet (no `before`). Pinterest has no native copy API — the service re-creates
 * the entity from `buildPinterestDuplicateCopy` (source minus read-only fields,
 * `options` applied, status forced to PAUSED). The expected post-state is that
 * same body, normalized with an empty `platformEntityId`.
 * Out-of-scope kinds are token-gated but not snapshot-governed.
 */
export async function runPinterestDuplicateDryRun(
  args: PinterestDuplicateDryRunArgs,
  service: PinterestServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors: DryRunValidationError[] = [];
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  if (inScope && service.getEntity) {
    const source = (await service.getEntity(
      args.entityType,
      { adAccountId: args.adAccountId },
      args.entityId,
      context
    )) as Record<string, unknown> | undefined;
    if (source && typeof source === "object") {
      const { body } = buildPinterestDuplicateCopy(
        args.entityType as PinterestEntityType,
        source,
        args.options
      );
      const currency = await resolvePinterestCurrency(
        service,
        args.entityType,
        body,
        args.adAccountId,
        context
      );
      const snapshot = buildPinterestSnapshot(args.entityType, "", body, {}, currency);
      if (snapshot) {
        expectedPostState = snapshot;
        expectedStateSource = "server_symbolic_apply";
      }
    }
  }

  // Out-of-scope kinds are token-gated but NOT snapshot-governed (plan
  // §Template A): skip the in-scope simulation guard for them.
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && (!inScope || expectedPostState !== undefined),
    validationErrors,
    validationSource: "symbolic",
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return inScope ? assertGovernedDryRunResult(result, "pinterest_duplicate_entity") : result;
}
