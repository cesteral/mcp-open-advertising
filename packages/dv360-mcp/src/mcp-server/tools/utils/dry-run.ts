// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Dry-run helpers for the DV360 `update_entity` tool. PR-C wiring.
 *
 * DV360's Display & Video 360 API does not expose a generic validate-only
 * mutation endpoint, and the `dv360_validate_entity` tool in this package is
 * itself client-side schema validation. `get_delivery_estimate` is a query,
 * not a write simulator. So both axes here are SYMBOLIC for round 1:
 *
 * - **Validation** runs the existing `getEntitySchemaForOperation(.., "update")`
 *   Zod schema against the merged patch. `validationSource: "symbolic"`.
 * - **Expected post-state** reads the current entity through `dv360Service.getEntity`
 *   and overlays the patch fields named in `updateMask`, producing a
 *   {@link NormalizedEntitySnapshot} for `lineItem`, `insertionOrder`, and
 *   `campaign`.
 *
 * A governed dry-run must never emit a `"none"` source: when validation or
 * expected-state production cannot complete (read-partner failure, entity
 * outside canonical scope), `assertGovernedDryRunResult` fails the call
 * instead — see `@cesteral/shared`.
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
  buildDv360Snapshot,
  ENTITY_KIND_MAP,
  lineItemBudgetUnitOf,
  lineItemBudgetUnitUndetermined,
  pinLineItemBudgetUnit,
  readParentBudgetUnit,
  readParentInsertionOrder,
  resolveDv360Currency,
  type Dv360ServiceLike,
} from "./capture-snapshot.js";
import { getEntityConfigDynamic, requiresArchiveBeforeDelete } from "./entity-mapping-dynamic.js";

export type { Dv360ServiceLike };

/**
 * Apply a dotted-path overlay onto a base object. Mutates `out` in place
 * for the path; non-leaf segments are created when missing.
 */
export function setPath(out: Record<string, any>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cursor: Record<string, any> = out;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (cursor[part] == null || typeof cursor[part] !== "object") {
      cursor[part] = {};
    }
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

export function getPath(obj: Record<string, any>, path: string): unknown {
  const parts = path.split(".");
  let cursor: any = obj;
  for (const part of parts) {
    cursor = cursor?.[part];
    if (cursor == null) return cursor;
  }
  return cursor;
}

export function deepClone<T>(v: T): T {
  return structuredClone(v);
}

/**
 * Symbolic apply: overlay patch fields named in updateMask onto a clone of
 * `preState`, then normalize. Pure (no I/O). Used by the testkit's
 * `assertContract` against fixture pairs and also by the dry-run handler.
 * `currency` is the advertiser's ISO 4217 code, which `preState` does not carry.
 */
export function applyDv360Patch(
  entityType: string,
  ids: Record<string, string>,
  preState: Record<string, unknown>,
  data: Record<string, unknown>,
  updateMask: string,
  currency: string
): NormalizedEntitySnapshot | undefined {
  if (typeof currency !== "string") {
    throw new TypeError(
      "applyDv360Patch requires the advertiser's ISO 4217 currency as its last argument: DV360 " +
        "amounts are micros of it and the entity does not carry it."
    );
  }
  const applied: Record<string, any> = deepClone(preState);
  const maskFields = updateMask
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
  for (const field of maskFields) {
    const v = getPath(data as Record<string, any>, field);
    if (v !== undefined) {
      setPath(applied, field, v);
    }
  }
  // The unit is output-only: the pre-state's is the platform's, a patch cannot set it.
  pinLineItemBudgetUnit(entityType, applied, lineItemBudgetUnitOf(preState));
  const snapshot = buildDv360Snapshot(entityType, ids, preState, applied, currency);
  return snapshot ?? undefined;
}

/**
 * Resolve the concrete `(operation, entityKind)` a `dv360_update_entity` call
 * dispatches to, from its `data` payload. The tool is a multi-operation
 * dispatcher; governance requires every response to name the capability the
 * call exercised. Pure (no I/O).
 */
export function resolveDv360DispatchedCapability(
  entityType: string,
  data: Record<string, unknown>
): DispatchedCapability {
  const status = typeof data.entityStatus === "string" ? data.entityStatus : undefined;
  let operation: string;
  if (status === "ENTITY_STATUS_ACTIVE") {
    operation = "resume";
  } else if (status === "ENTITY_STATUS_PAUSED") {
    operation = "pause";
  } else if (status) {
    // ARCHIVED / DRAFT / SCHEDULED_FOR_DELETION and any other transition.
    operation = "update_status";
  } else if ("budget" in data) {
    operation = "update_budget";
  } else {
    operation = "update";
  }
  // Out-of-scope kinds (creative, adGroup, advertiser, …) resolve to
  // `canonicalEntityKind: null` — still token-gated under enforce, just no
  // canonical snapshot — exactly as create/delete/duplicate do. Emitting the
  // raw platform `entityType` here instead would hand governance a string that
  // is not a member of `CanonicalEntityKind`, which it would then mis-classify
  // as a recognized kind still owing a snapshot.
  return {
    operation,
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

/**
 * Resolve the `(operation, entityKind)` for a `dv360_delete_entity` call.
 * Out-of-scope types (creative, adGroup, advertiser, …) resolve to
 * `canonicalEntityKind: null` — still token-gated under enforce, just no
 * canonical snapshot. Pure.
 */
export function resolveDv360DeleteCapability(entityType: string): DispatchedCapability {
  return {
    operation: "delete",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] || null,
  };
}

/**
 * Resolve the `(create, entityKind)` for a `dv360_create_entity` call.
 * Out-of-scope types (creative, adGroup, advertiser, …) resolve to
 * `canonicalEntityKind: null` — still token-gated under enforce, just no
 * canonical snapshot. Pure.
 */
export function resolveDv360CreateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "create",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] || null,
  };
}

export interface Dv360CreateDryRunArgs {
  entityType: string;
  /** Parent IDs resolved from the input (no entity ID — create has none yet). */
  ids: Record<string, string>;
  /** The merged create payload (parent IDs already folded into the data). */
  data: Record<string, unknown>;
}

/**
 * Symbolic dry-run for `dv360_create_entity`. Validation is the injected Zod
 * create-schema validator; the expected post-state is the would-be-created
 * entity (symbolic apply of the create payload over an empty base — create has
 * no `before`). The new entity has no ID pre-create, so `platformEntityId` is
 * the empty-string placeholder (the parent IDs in `ids` only supply
 * `accountId`). The only I/O is the advertiser's currency, which the snapshot's
 * amounts are denominated in (read once per advertiser and session).
 */
export async function runDv360CreateDryRun(
  args: Dv360CreateDryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext,
  validateOperation?: (entityType: string, data: Record<string, unknown>) => DryRunValidationError[]
): Promise<DryRunResult> {
  const validationErrors = validateOperation ? validateOperation(args.entityType, args.data) : [];

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[args.entityType]) {
    // `budget.budgetUnit` is output-only: the new line item inherits it from its
    // parent insertion order, so that is the unit, whatever the payload claims.
    const data = deepClone(args.data);
    // One read of the parent insertion order serves both: its unit, and its
    // campaign, which the line item's `parents` names beside the insertion
    // order (the real create returns `campaignId`; the payload does not).
    const parentIo = await readParentInsertionOrder(
      dv360Service,
      args.entityType,
      args.ids,
      data,
      context
    );
    if (data.campaignId == null && typeof parentIo?.campaignId === "string") {
      data.campaignId = parentIo.campaignId;
    }
    const parentUnit = await readParentBudgetUnit(
      dv360Service,
      args.entityType,
      args.ids,
      data,
      context,
      parentIo
    );
    const conflict = pinLineItemBudgetUnit(args.entityType, data, parentUnit);
    if (conflict) validationErrors.push(conflict);
    const unitError = lineItemBudgetUnitUndetermined(args.entityType, {}, data);
    if (unitError) validationErrors.push(unitError);
    const currency = await resolveDv360Currency(dv360Service, args.entityType, args.ids, context);
    const snapshot = buildDv360Snapshot(args.entityType, args.ids, {}, data, currency);
    if (snapshot) {
      expectedPostState = { ...snapshot, platformEntityId: "" };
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
  return inScope ? assertGovernedDryRunResult(result, "dv360_create_entity") : result;
}

export interface Dv360DeleteDryRunArgs {
  entityType: string;
  ids: Record<string, string>;
}

/**
 * Symbolic dry-run for `dv360_delete_entity`. Validation is symbolic; the
 * expected post-state is the current entity with `ENTITY_STATUS_DELETED`
 * (canonical `deleted`). DV360 rejects deleting a campaign, insertion order,
 * line item or creative that is not archived (v4 Discovery, `*.delete`: "should
 * be archived first … to be able to delete it"), so the dry-run reads the
 * entity for every such type — including the out-of-governed-scope `creative`
 * — and surfaces a non-archived entity as a validation error rather than
 * approving a delete the real API will reject.
 */
export async function runDv360DeleteDryRun(
  args: Dv360DeleteDryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  return (await runDv360DeleteDryRunDetailed(args, dv360Service, context)).result;
}

/**
 * {@link runDv360DeleteDryRun} that also returns the entity it read: the one
 * that would be deleted (`undefined` when delete is unsupported for the type).
 */
export async function runDv360DeleteDryRunDetailed(
  args: Dv360DeleteDryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext
): Promise<{ result: DryRunResult; current?: Record<string, any> }> {
  let entity: Record<string, any> | undefined;
  const validationErrors: DryRunValidationError[] = [];
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  const archiveRequired = requiresArchiveBeforeDelete(args.entityType);

  if (!getEntityConfigDynamic(args.entityType).supportsDelete) {
    validationErrors.push({
      code: "DELETE_NOT_SUPPORTED",
      message: `DV360 has no delete method for ${args.entityType}`,
      field: "entityType",
    });
  } else if (dv360Service.getEntity) {
    const current = (await dv360Service.getEntity(args.entityType, args.ids, context)) as Record<
      string,
      any
    >;
    if (current && typeof current === "object") {
      entity = current;
      if (archiveRequired && current.entityStatus !== "ENTITY_STATUS_ARCHIVED") {
        validationErrors.push({
          // e.g. LINE_ITEM_NOT_ARCHIVED, INSERTION_ORDER_NOT_ARCHIVED
          code: `${args.entityType.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}_NOT_ARCHIVED`,
          message: `DV360 requires a ${args.entityType} to be in ENTITY_STATUS_ARCHIVED before deletion (current: ${
            current.entityStatus ?? "unknown"
          }; set via dv360_bulk_update_status)`,
          field: "entityStatus",
        });
      }
      const currency = await resolveDv360Currency(dv360Service, args.entityType, args.ids, context);
      const snapshot = buildDv360Snapshot(
        args.entityType,
        args.ids,
        current,
        { ...current, entityStatus: "ENTITY_STATUS_DELETED" },
        currency
      );
      if (snapshot) {
        expectedPostState = snapshot;
        expectedStateSource = "server_symbolic_apply";
      }
    }
  }

  // Out-of-scope kinds are token-gated but NOT snapshot-governed (plan
  // §Template A): they legitimately resolve canonicalEntityKind: null and emit
  // no canonical snapshot — on dry-run as well as execute. The in-scope
  // simulation guard (`assertGovernedDryRunResult`) must therefore be skipped
  // for them; applying it would fail an honest no-snapshot result.
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && (!inScope || expectedPostState !== undefined),
    validationErrors,
    validationSource: "symbolic",
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return {
    result: inScope ? assertGovernedDryRunResult(result, "dv360_delete_entity") : result,
    ...(entity ? { current: entity } : {}),
  };
}

export interface Dv360DryRunArgs {
  entityType: string;
  ids: Record<string, string>;
  data: Record<string, unknown>;
  updateMask: string;
}

/**
 * The current value of each field path in `updateMask`, read from the entity
 * as the platform returns it — the `previousValues` an update reports.
 */
export function previousValuesForMask(
  current: Record<string, any> | undefined,
  updateMask: string
): Record<string, any> {
  const previousValues: Record<string, any> = {};
  for (const field of updateMask.split(",").map((f) => f.trim())) {
    if (!field) continue;
    let value: any = current;
    for (const part of field.split(".")) value = value?.[part];
    previousValues[field] = value;
  }
  return previousValues;
}

export async function runDv360UpdateDryRun(
  input: Dv360DryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext,
  // Optional injected validator so callers can pass the Zod schema produced
  // by `getEntitySchemaForOperation`. The tool always supplies it.
  validateOperation?: (
    entityType: string,
    merged: Record<string, unknown>
  ) => DryRunValidationError[]
): Promise<DryRunResult> {
  return (await runDv360UpdateDryRunDetailed(input, dv360Service, context, validateOperation))
    .result;
}

/**
 * {@link runDv360UpdateDryRun} that also returns what the read of the current
 * entity yielded for the fields in `updateMask` (`previousValues`).
 */
export async function runDv360UpdateDryRunDetailed(
  input: Dv360DryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext,
  validateOperation?: (
    entityType: string,
    merged: Record<string, unknown>
  ) => DryRunValidationError[]
): Promise<{
  result: DryRunResult;
  previousValues: Record<string, any>;
  /** The entity with the update's masked fields overlaid (the symbolic apply). */
  applied: Record<string, any>;
  /** The entity as read before the apply (undefined when no reader is wired). */
  current: Record<string, any> | undefined;
}> {
  let validationErrors: DryRunValidationError[] = [];
  let current: Record<string, any> | undefined;

  // A read failure propagates: a governed dry-run that cannot simulate must
  // fail the call (see assertGovernedDryRunResult below), not swallow the
  // error and return an incomplete payload the governance layer would reject.
  if (dv360Service.getEntity) {
    current = (await dv360Service.getEntity(input.entityType, input.ids, context)) as Record<
      string,
      any
    >;
  }

  // Symbolic apply: overlay each field named in updateMask onto a clone of
  // current. If we have no current we still build a partial overlay so the
  // validator sees the shape, but we will not emit a snapshot.
  const applied: Record<string, any> = current ? deepClone(current) : {};
  const maskFields = input.updateMask
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
  for (const field of maskFields) {
    const v = getPath(input.data, field);
    if (v !== undefined) {
      setPath(applied, field, v);
    }
  }

  if (validateOperation) {
    validationErrors = validateOperation(input.entityType, applied);
  }

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (current) {
    // `budgetUnit` is output-only: the current line item's is the platform's,
    // and a mask that replaces the whole `budget` neither carries it nor can
    // change it. A unit in the payload is replaced by the current one (and
    // refused if it differs); if the current line item has none, the budget is
    // of unknown size and the dry run says so.
    const conflict = pinLineItemBudgetUnit(
      input.entityType,
      applied,
      lineItemBudgetUnitOf(current)
    );
    if (conflict) validationErrors.push(conflict);
    const unitError = lineItemBudgetUnitUndetermined(input.entityType, current, applied);
    if (unitError) validationErrors.push(unitError);
    const currency = await resolveDv360Currency(dv360Service, input.entityType, input.ids, context);
    const snapshot = buildDv360Snapshot(input.entityType, input.ids, current, applied, currency);
    if (snapshot) {
      expectedPostState = snapshot;
      expectedStateSource = "server_symbolic_apply";
    }
  }

  // Out-of-scope kinds are token-gated but NOT snapshot-governed (plan
  // §Template A): they legitimately resolve canonicalEntityKind: null and emit
  // no canonical snapshot — on dry-run as well as execute. The in-scope
  // simulation guard (`assertGovernedDryRunResult`) must therefore be skipped
  // for them; applying it would fail an honest no-snapshot result, so a dry-run
  // on e.g. `creative` would throw even though the real write and the
  // create/delete dry-runs on the same kind succeed.
  const inScope = Boolean(ENTITY_KIND_MAP[input.entityType]);
  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0,
    validationErrors,
    validationSource: "symbolic",
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return {
    result: inScope ? assertGovernedDryRunResult(result, "dv360_update_entity") : result,
    previousValues: previousValuesForMask(current, input.updateMask),
    applied,
    current,
  };
}

/**
 * Resolve the `(duplicate, entityKind)` for a `dv360_duplicate_entity` call.
 * Only insertionOrder / lineItem are duplicatable and both are governed kinds,
 * so `canonicalEntityKind` is non-null for every valid input; the `?? null`
 * keeps the contract honest if the tool's enum ever widens. Pure.
 */
export function resolveDv360DuplicateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "duplicate",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface Dv360DuplicateDryRunArgs {
  entityType: string;
  /** Parent + source-entity IDs (advertiserId + `<entityType>Id`). */
  ids: Record<string, string>;
  /** Custom name for the copy; defaults to `Copy of {source displayName}`. */
  displayName?: string;
}

/**
 * Symbolic dry-run for `dv360_duplicate_entity`. The copy does not exist yet
 * (no `before`). Both duplicatable kinds are created as new entities, and
 * DV360's create methods accept only `ENTITY_STATUS_DRAFT` for insertion orders
 * and line items (v4 Discovery `InsertionOrder.entityStatus` /
 * `LineItem.entityStatus`: "For Create… method, only `ENTITY_STATUS_DRAFT` is
 * allowed"). The insertion-order copy is created DRAFT explicitly; the native
 * line-item duplicate documents no landing status, so DRAFT is projected and
 * the execute path pauses the copy if DV360 ever returns it ACTIVE. The
 * expected post-state is the SOURCE re-projected as the copy: read the source,
 * overlay DRAFT and the copy name, and emit it with an empty `platformEntityId`
 * (the new ID is assigned on execute — the parent IDs in `ids` only supply
 * `accountId`).
 */
export async function runDv360DuplicateDryRun(
  args: Dv360DuplicateDryRunArgs,
  dv360Service: Dv360ServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors: DryRunValidationError[] = [];
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  const inScope = Boolean(ENTITY_KIND_MAP[args.entityType]);
  if (inScope && dv360Service.getEntity) {
    const source = (await dv360Service.getEntity(args.entityType, args.ids, context)) as Record<
      string,
      any
    >;
    if (source && typeof source === "object") {
      // Insertion orders and line items can only be created as DRAFT.
      const landingStatus = "ENTITY_STATUS_DRAFT";
      // The service renames the copy: `displayName` if supplied, else
      // `Copy of {source displayName}`.
      const sourceName = typeof source.displayName === "string" ? source.displayName : undefined;
      const copyName =
        args.displayName ?? (sourceName != null ? `Copy of ${sourceName}` : undefined);
      const applied = {
        ...source,
        entityStatus: landingStatus,
        ...(copyName != null ? { displayName: copyName } : {}),
      };
      const unitError = lineItemBudgetUnitUndetermined(args.entityType, source, applied);
      if (unitError) validationErrors.push(unitError);
      const currency = await resolveDv360Currency(dv360Service, args.entityType, args.ids, context);
      const snapshot = buildDv360Snapshot(args.entityType, args.ids, source, applied, currency);
      if (snapshot) {
        // The copy has no entity ID yet pre-duplicate; the parent IDs would
        // otherwise mislabel platformEntityId with the source's ID.
        expectedPostState = { ...snapshot, platformEntityId: "" };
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
  return inScope ? assertGovernedDryRunResult(result, "dv360_duplicate_entity") : result;
}

/**
 * Dry-run check shared by `dv360_manage_custom_bidding_script` (SCRIPT_BASED
 * algorithms) and `_rules` (RULE_BASED): read the algorithm and refuse one of
 * the other type, which DV360 would reject at execute ("SCRIPT_BASED not
 * supported via API"). An unreadable algorithm is an error too, since the call
 * could not succeed against it. Returns the error, or undefined when it fits.
 */
export async function checkCustomBiddingAlgorithmType(
  dv360Service: Dv360ServiceLike,
  ids: { customBiddingAlgorithmId: string; advertiserId?: string; partnerId?: string },
  expected: "SCRIPT_BASED" | "RULE_BASED",
  context: RequestContext
): Promise<DryRunValidationError | undefined> {
  try {
    const algorithm = (await dv360Service.getEntity?.(
      "customBiddingAlgorithm",
      Object.fromEntries(Object.entries(ids).filter(([, v]) => v)) as Record<string, string>,
      context
    )) as { customBiddingAlgorithmType?: string } | undefined;
    const actual = algorithm?.customBiddingAlgorithmType;
    if (actual !== expected) {
      return {
        code: "ALGORITHM_TYPE_MISMATCH",
        message: `Algorithm ${ids.customBiddingAlgorithmId} is ${actual ?? "of unknown type"}; this tool works on ${expected} algorithms only`,
        field: "customBiddingAlgorithmId",
      };
    }
  } catch (error) {
    return {
      code: "ENTITY_READ_FAILED",
      message: `Could not read algorithm ${ids.customBiddingAlgorithmId}: ${error instanceof Error ? error.message : String(error)}`,
      field: "customBiddingAlgorithmId",
    };
  }
  return undefined;
}
