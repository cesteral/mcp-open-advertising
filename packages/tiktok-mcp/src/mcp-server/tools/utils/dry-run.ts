// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Dry-run helpers for the TikTok `update_entity` tool. R3-U4 wiring.
 *
 * TikTok exposes NO native validate / preview / draft mode for entity
 * mutations — `/campaign/update/`, `/adgroup/update/` and `/ad/update/` are
 * plain POST endpoints. So both axes here are SYMBOLIC:
 *
 * - **Validation** runs a small set of business rules (operation_status enum,
 *   budget non-negativity, budget_mode enum) against the requested patch.
 *   `validationSource: "symbolic"`.
 * - **Expected post-state** reads the current entity through the read partner
 *   and shallow-merges the patch (TikTok POST overlays provided fields), then
 *   normalizes. `expectedStateSource: "server_symbolic_apply"`.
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
  buildTiktokSnapshot,
  resolveTiktokCurrency,
  ENTITY_KIND_MAP,
  type TiktokServiceLike,
  newAdOf,
} from "./capture-snapshot.js";
import { smartPlusTypeOf, routedUpdateFieldErrors } from "./smart-plus-mapping.js";
import { adUpdateShapeErrors } from "../../../services/tiktok/tiktok-service.js";
import {
  campaignCopyOptionErrors,
  CAMPAIGN_COPY_SUPPORTED_OBJECTIVES,
} from "../../../services/tiktok/campaign-copy.js";

export type { TiktokServiceLike };

const VALID_OPERATION_STATUS = ["ENABLE", "DISABLE", "DELETE"];
const VALID_BUDGET_MODE = ["BUDGET_MODE_DAY", "BUDGET_MODE_TOTAL", "BUDGET_MODE_INFINITE"];

/** Symbolic validation of the requested patch. Pure (no I/O). */
export function symbolicValidate(data: Record<string, unknown>): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];

  if ("operation_status" in data) {
    const status = data.operation_status;
    if (typeof status !== "string" || !VALID_OPERATION_STATUS.includes(status)) {
      errors.push({
        code: "INVALID_OPERATION_STATUS",
        message: `operation_status must be one of ${VALID_OPERATION_STATUS.join(", ")} — got ${String(status)}`,
        field: "data.operation_status",
      });
    }
  }

  if ("budget" in data && data.budget != null) {
    const n = typeof data.budget === "string" ? Number(data.budget) : Number(data.budget);
    if (!Number.isFinite(n) || n < 0) {
      errors.push({
        code: "INVALID_BUDGET",
        message: "budget must be a non-negative number (advertiser currency major units)",
        field: "data.budget",
      });
    }
  }

  if ("budget_mode" in data && data.budget_mode != null) {
    const mode = data.budget_mode;
    if (typeof mode !== "string" || !VALID_BUDGET_MODE.includes(mode)) {
      errors.push({
        code: "INVALID_BUDGET_MODE",
        message: `budget_mode must be one of ${VALID_BUDGET_MODE.join(", ")} — got ${String(mode)}`,
        field: "data.budget_mode",
      });
    }
  }

  return errors;
}

/**
 * Update-only checks for a status change sent through `tiktok_update_entity`
 * as `data.operation_status`. Pure (no I/O).
 *
 * basis: TikTok's official SDK (tiktok/tiktok-business-api-sdk @ f809c39,
 * python_sdk/docs): CampaignUpdateBody, AdgroupUpdateBody and AdUpdateBody
 * have no `operation_status` field, while CampaignStatusUpdateBody,
 * AdgroupStatusUpdateBody and AdStatusUpdateBody take `operation_status` with
 * the id list (`campaign_ids` / `adgroup_ids` / `ad_ids`). So a status change
 * goes to `{entity}/status/update/` as its own request (`updateEntityLogic`),
 * and cannot ride along with field changes to `{entity}/update/`, where it used
 * to be dropped while the call reported a pause or resume.
 *
 * DELETE is refused here: it is irreversible, and `tiktok_delete_entity` asks
 * for confirmation first.
 */
export function updateStatusShapeErrors(data: Record<string, unknown>): DryRunValidationError[] {
  if (!("operation_status" in data)) return [];
  const errors: DryRunValidationError[] = [];
  const others = Object.keys(data).filter(
    (key) => key !== "operation_status" && key !== "advertiser_id"
  );
  if (others.length > 0) {
    errors.push({
      code: "MIXED_STATUS_UPDATE",
      message: `operation_status must be sent on its own: TikTok changes status through {entity}/status/update/, a separate request from the {entity}/update/ that takes ${others.join(", ")}. Send the field changes and the status change as two calls.`,
      field: "data.operation_status",
    });
  }
  if (data.operation_status === "DELETE") {
    errors.push({
      code: "DELETE_NOT_SUPPORTED",
      message:
        "operation_status DELETE is irreversible and is not sent through tiktok_update_entity; use tiktok_delete_entity, which asks for confirmation.",
      field: "data.operation_status",
    });
  }
  return errors;
}

/**
 * Symbolic apply: shallow-merge `data` into `preState`, then normalize. Pure
 * (no I/O). Used by the testkit's `assertContract` against fixture pairs and
 * mirrors what the dry-run handler does in-tool.
 */
export function applyTiktokPatch(
  entityType: string,
  entityId: string,
  preState: Record<string, unknown>,
  data: Record<string, unknown>,
  currency: string = "USD"
): NormalizedEntitySnapshot | undefined {
  const snapshot = buildTiktokSnapshot(entityType, entityId, preState, data, currency);
  return snapshot ?? undefined;
}

/** Keys a payload may carry and still be labelled `update_budget`: the budget fields and the ids that address the entity. */
const BUDGET_ONLY_KEYS: ReadonlySet<string> = new Set([
  "budget",
  "budget_mode",
  "advertiser_id",
  "campaign_id",
  "adgroup_id",
  "ad_id",
]);

/**
 * Resolve the concrete `(operation, entityKind)` a `tiktok_update_entity`
 * call dispatches to, from its `data` payload. The tool is a multi-operation
 * dispatcher; governance requires every response to name the capability the
 * call exercised. Pure (no I/O).
 */
export function resolveTiktokDispatchedCapability(
  entityType: string,
  data: Record<string, unknown>
): DispatchedCapability {
  const operationStatus = data.operation_status;
  let operation: string;
  if (operationStatus === "DISABLE") {
    operation = "pause";
  } else if (operationStatus === "ENABLE") {
    operation = "resume";
  } else if (operationStatus) {
    // DELETE and any other operation_status value.
    operation = "update_status";
  } else if ("budget" in data && Object.keys(data).every((key) => BUDGET_ONLY_KEYS.has(key))) {
    // A budget change that also renames or retargets is a plain `update`: the
    // platform takes the budget effect from the before/after diff, not the label (#506).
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
 * Resolve the `(operation, entityKind)` for a `tiktok_create_entity` call.
 * Out-of-scope types resolve to `canonicalEntityKind: null`. Pure.
 */
export function resolveTiktokCreateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "create",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface TiktokCreateDryRunArgs {
  entityType: string;
  data: Record<string, unknown>;
}

/**
 * Symbolic dry-run for `tiktok_create_entity`. No pre-state; expected post-state
 * is the would-be-created entity (the `data` payload normalized, empty
 * pre-state). `platformEntityId` is empty — assigned by the server on execute.
 */
export async function runTiktokCreateDryRun(
  args: TiktokCreateDryRunArgs,
  service: TiktokServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors = symbolicValidate(args.data);
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";
  if (ENTITY_KIND_MAP[args.entityType]) {
    const currency = await resolveTiktokCurrency(service, args.entityType, args.data, context);
    const snapshot = buildTiktokSnapshot(
      args.entityType,
      "",
      {},
      newAdOf(args.entityType, args.data),
      currency,
      service.advertiserId
    );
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
  return inScope ? assertGovernedDryRunResult(result, "tiktok_create_entity") : result;
}

export interface TiktokDryRunArgs {
  entityType: string;
  entityId: string;
  data: Record<string, unknown>;
}

export async function runTiktokUpdateDryRun(
  input: TiktokDryRunArgs,
  service: TiktokServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const isStatusChange = "operation_status" in input.data;
  const validationErrors = [
    ...symbolicValidate(input.data),
    ...updateStatusShapeErrors(input.data),
    // An ad update must map onto AdUpdateBody (creatives[0].ad_id = entityId);
    // the execute path refuses the same payloads (TikTokService.updateEntity).
    // A status change goes to ad/status/update/ instead, which takes ad_ids.
    ...(input.entityType === "ad" && !isStatusChange
      ? adUpdateShapeErrors(input.entityId, input.data)
      : []),
  ];

  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  // A read failure propagates: a governed dry-run that cannot simulate must
  // fail the call (see assertGovernedDryRunResult below), not swallow the
  // error and return an incomplete payload the governance layer would reject.
  if (ENTITY_KIND_MAP[input.entityType] && service.getEntity) {
    const current = (await service.getEntity(input.entityType, input.entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (current && typeof current === "object") {
      validationErrors.push(
        ...routedUpdateFieldErrors(smartPlusTypeOf(input.entityType, current), input.data)
      );
      const currency = await resolveTiktokCurrency(
        service,
        input.entityType,
        { ...current, ...input.data },
        context
      );
      const snapshot = buildTiktokSnapshot(
        input.entityType,
        input.entityId,
        current,
        input.data,
        currency,
        service.advertiserId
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
    "tiktok_update_entity"
  );
}

/**
 * Resolve the `(duplicate, entityKind)` for a `tiktok_duplicate_entity` call.
 * Out-of-scope types resolve to `canonicalEntityKind: null` — token-gated, no
 * canonical snapshot. Pure.
 */
export function resolveTiktokDuplicateCapability(entityType: string): DispatchedCapability {
  return {
    operation: "duplicate",
    canonicalEntityKind: ENTITY_KIND_MAP[entityType] ?? null,
  };
}

export interface TiktokDuplicateDryRunArgs {
  /** Always `campaign`: the tool refuses other kinds before a dry run. */
  entityType: string;
  /** ID of the SOURCE campaign. */
  entityId: string;
  options?: Record<string, unknown>;
}

/**
 * Symbolic dry-run for `tiktok_duplicate_entity`. TikTok has no native
 * validator for the copy task, so the copy is projected from the source: the
 * campaign as read, named `options.campaign_name` or TikTok's default
 * `COPIED_{source name}`, with `options.budget` if given, and always disabled
 * (the copy task is sent `operation_status: "DISABLE"`). `platformEntityId` is
 * empty: TikTok assigns it when the task runs. A read failure propagates, as
 * for update: a governed dry run that cannot simulate must fail.
 */
export async function runTiktokDuplicateDryRun(
  args: TiktokDuplicateDryRunArgs,
  service: TiktokServiceLike,
  context: RequestContext
): Promise<DryRunResult> {
  const validationErrors = campaignCopyOptionErrors(args.options);
  let expectedPostState: NormalizedEntitySnapshot | undefined;
  let expectedStateSource: DryRunResult["expectedStateSource"] = "none";

  if (service.getEntity) {
    const source = (await service.getEntity(args.entityType, args.entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (source && typeof source === "object") {
      const objective = source.objective_type;
      if (
        typeof objective === "string" &&
        !CAMPAIGN_COPY_SUPPORTED_OBJECTIVES.includes(objective)
      ) {
        validationErrors.push({
          code: "UNSUPPORTED_OBJECTIVE",
          message: `TikTok's copy task cannot copy a ${objective} campaign (supported: ${CAMPAIGN_COPY_SUPPORTED_OBJECTIVES.join(", ")}).`,
          field: "entityId",
        });
      }
      const { campaign_id: _id, create_time: _c, modify_time: _m, ...rest } = source;
      const projected: Record<string, unknown> = {
        ...rest,
        campaign_name:
          typeof args.options?.campaign_name === "string"
            ? args.options.campaign_name
            : `COPIED_${String(source.campaign_name ?? "")}`,
        ...(args.options?.budget !== undefined ? { budget: args.options.budget } : {}),
        operation_status: "DISABLE",
      };
      const currency = await resolveTiktokCurrency(service, args.entityType, projected, context);
      const snapshot = buildTiktokSnapshot(
        args.entityType,
        "",
        projected,
        {},
        currency,
        service.advertiserId
      );
      if (snapshot) {
        expectedPostState = snapshot;
        expectedStateSource = "server_symbolic_apply";
      }
    }
  }

  const result: DryRunResult = {
    wouldSucceed: validationErrors.length === 0 && expectedPostState !== undefined,
    validationErrors,
    validationSource: "symbolic",
    expectedStateSource,
    ...(expectedPostState ? { expectedPostState } : {}),
  };
  return assertGovernedDryRunResult(result, "tiktok_duplicate_entity");
}
