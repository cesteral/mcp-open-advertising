// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { assertMsAdsPayloadAccountScope } from "../utils/account-scope.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getEntityConfig,
  getEntityTypeEnum,
  missingDeleteParentMessage,
  type MsAdsEntityType,
} from "../utils/entity-mapping.js";
import { mapMsAdsItemOutcomes } from "../../../services/msads/partial-errors.js";
import {
  elicitBulkDeleteConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { guardBeforeWrite, withMsAdsWriteOutcome } from "../../../services/msads/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "msads_delete_entity";
const TOOL_TITLE = "Delete Microsoft Ads Entity";
const TOOL_DESCRIPTION = `Delete one or more Microsoft Advertising entities by their IDs.

This is a destructive operation — entities will be permanently deleted.`;

const EFFECT_KIND = "entities_deleted";

export const DeleteEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to delete"),
    entityIds: z.array(z.string()).min(1).describe("Array of entity IDs to delete"),
    additionalParams: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Additional parameters (e.g., AccountId)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk delete) without prompting for confirmation or calling the Microsoft Ads API. No entities are deleted."
      ),
  })
  .describe("Parameters for deleting Microsoft Ads entities");

export const DeleteEntityOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` when Microsoft Ads' answer confirms it, `refused` when nothing was sent for it, otherwise `unknown` (an item listed in PartialErrors, a 2xx that does not confirm it)."
          ),
        })
      )
      .describe("Per-id outcome, in the order of `entityIds`"),
    response: z
      .record(z.string(), z.any())
      .optional()
      .describe("Raw Microsoft Ads delete response (PartialErrors / BatchErrors)"),
    entityType: z.string(),
    totalRequested: z.number(),
    successCount: z
      .number()
      .describe("Number of ids Microsoft Ads accepted (requested − PartialErrors)"),
    failureCount: z.number().describe("Number of ids Microsoft Ads rejected via PartialErrors"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entities were deleted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entities_deleted` + scalar batch audit summary with requested/succeeded/failed counts derived from the Microsoft Ads PartialErrors). Present on a confirmed execute. A bulk delete is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any request stopped it (validation, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity deletion result");

type DeleteEntityInput = z.infer<typeof DeleteEntityInputSchema>;
type DeleteEntityOutput = z.infer<typeof DeleteEntityOutputSchema>;

/** `additionalParams` names the parent, never other entities to delete. */
function targetConflicts(input: DeleteEntityInput) {
  const { idsField } = getEntityConfig(input.entityType as MsAdsEntityType);
  return payloadTargetConflicts(
    input.additionalParams,
    [{ argument: "entityIds", value: input.entityIds, fields: [idsField] }],
    "additionalParams"
  );
}

export async function deleteEntityLogic(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteEntityOutput> {
  guardBeforeWrite(input.dry_run, () =>
    assertMsAdsPayloadAccountScope(sdkContext, input.additionalParams, "additionalParams")
  );
  // Effect-class write: a bulk delete batch is governed as one batch effect, not
  // one canonical entity. Snapshot-level bulk governance is a future contract.
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(input);
    return {
      confirmed: true,
      results: [],
      entityType: input.entityType,
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  guardBeforeWrite(input.dry_run, () => assertNoTargetConflicts(targetConflicts(input)));

  // The write outcome (#422, #444): a failure before the Delete request (a
  // declined confirmation, no session) is a refusal with evidence; the batch's
  // own outcome follows from its rows (`bulkWriteOutcome`).
  return withMsAdsWriteOutcome((markDispatched) =>
    runDelete(input, context, sdkContext, dispatchedCapability, markDispatched)
  );
}

async function runDelete(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  dispatchedCapability: DispatchedCapability,
  markDispatched: () => number
): Promise<DeleteEntityOutput> {
  const confirmed = await elicitBulkDeleteConfirmation({
    count: input.entityIds.length,
    entityLabel: input.entityType,
    impactPreview: input.entityIds,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      results: [],
      entityType: input.entityType,
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const { msadsService } = resolveSessionServices(sdkContext);

  markDispatched();
  const result = (await msadsService.deleteEntity(
    input.entityType as MsAdsEntityType,
    input.entityIds,
    input.additionalParams,
    context
  )) as Record<string, unknown>;

  // Microsoft Ads delete is a single batch call that returns HTTP 200 even when
  // some ids fail — the per-item failures arrive as `PartialErrors[].Index`. Count
  // them so the effect reports the real outcome rather than blanket success.
  const requested = input.entityIds.length;
  const outcomes = mapMsAdsItemOutcomes(result, requested);
  // A row is applied only when the answer is a JSON object that lists no error
  // for it; a row Microsoft Ads listed in PartialErrors is unknown.
  const answerIsObject = typeof result === "object" && result !== null && !Array.isArray(result);
  const results = outcomes.map((o) => ({
    entityId: input.entityIds[o.index] ?? String(o.index),
    success: o.success,
    ...(o.error ? { error: o.error } : {}),
    outcome: o.success && answerIsObject ? ("applied" as const) : ("unknown" as const),
  }));
  const failedCount = outcomes.filter((o) => !o.success).length;
  const succeeded = requested - failedCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested,
      succeeded,
      failed: failedCount,
      partial_success: succeeded > 0 && failedCount > 0,
    },
  };

  return {
    confirmed: true,
    results,
    response: result,
    entityType: input.entityType,
    totalRequested: requested,
    successCount: succeeded,
    failureCount: failedCount,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `delete_entity`. Validates every id is non-empty
 * and that `additionalParams` carries the parent element the type's Delete
 * request requires (`missingDeleteParentMessage`), and projects the would-be
 * effect (an N-item delete of one entity kind). Microsoft Ads has no native
 * bulk validate, so both axes are symbolic. Pure.
 */
function buildBulkEffectDryRun(input: DeleteEntityInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  const missingParent = missingDeleteParentMessage(
    input.entityType as MsAdsEntityType,
    input.additionalParams
  );
  if (missingParent) {
    validationErrors.push({
      code: "MISSING_PARENT_ID",
      message: missingParent,
      field: "additionalParams",
    });
  }
  input.entityIds.forEach((entityId, i) => {
    if (!entityId || entityId.trim().length === 0) {
      validationErrors.push({
        code: "INVALID_ENTITY_ID",
        message: `entityIds[${i}] must be a non-empty entity ID`,
        field: `entityIds.${i}`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType, requested: input.entityIds.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function deleteEntityResponseFormatter(result: DeleteEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    const kind = result.dryRun.expectedEffect?.summary.entity_kind ?? "entity";
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk-deleting ${String(n)} ${String(kind)}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were deleted.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Bulk deletion of ${result.entityType} entities cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const total = result.successCount + result.failureCount;
  const failedNote =
    result.failureCount > 0 ? ` (${result.failureCount} rejected via PartialErrors)` : "";
  return [
    {
      type: "text" as const,
      text: `Deleted ${result.successCount}/${total} ${result.entityType} entities${failedNote}\n\nResults:\n${JSON.stringify(result.results, null, 2)}\n\nResponse:\n${JSON.stringify(result.response ?? {}, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const deleteEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DeleteEntityInputSchema,
  outputSchema: DeleteEntityOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "delete_entity",
      operation: ["bulk_job"],
      // Effect-class: a bulk delete batch is governed as one batch effect (no
      // canonical per-entity snapshot).
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.delete_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Delete campaigns",
      input: {
        entityType: "campaign",
        entityIds: ["123456", "789012"],
        additionalParams: { AccountId: "987654321" },
      },
    },
  ],
  logic: deleteEntityLogic,
  responseFormatter: deleteEntityResponseFormatter,
  // results[].error and response are the raw delete response (PartialErrors text), printed in block 0. dryRun not declared: the bulk effect dry run is symbolic over caller ids (no read).
  untrustedContent: {
    structuredPaths: ["$.results", "$.response", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
