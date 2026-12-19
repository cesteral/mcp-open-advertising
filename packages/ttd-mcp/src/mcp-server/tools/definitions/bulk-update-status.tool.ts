// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import { getEntityTypeEnum, type TtdEntityType } from "../utils/entity-mapping.js";
import {
  BulkOperationResultWithOutcomeSchema,
  elicitBulkStatusChangeConfirmation,
  isTerminalStatusValue,
  terminalStatusValuesFor,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  buildWrittenValues,
} from "@cesteral/shared";
import { ttdStatusFields } from "../../../services/ttd/ttd-service.js";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  BulkProjectedRow,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update TTD Entity Status";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the availability status for multiple The Trade Desk entities of the same type.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Statuses:**
- \`Available\` — active. On an ad group this switches it on (\`IsEnabled: true\`)
- \`Paused\` — ad groups only: switches them off (\`IsEnabled: false\`). TTD has no paused state for campaigns or other types; to stop a campaign, pause its ad groups
- \`Archived\` — permanently deactivated (cannot be un-archived)

**Note:** Each entity gets one partial PUT containing only its ID and the one status field; no other field is read or written. Each row reports the status field it wrote (\`changed\`: field and new value); Preview change reads each entity and lists the change with its previous value under \`projectedRows\`. TTD has no optimistic locking, so the last write wins; avoid running multiple status updates for the same entity in parallel.`;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(100)
      .describe("Array of entity IDs to update (max 100)"),
    status: z
      .enum(["Available", "Paused", "Archived"])
      .describe("New status. `Paused` applies to ad groups only"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation or writing. No statuses are changed."
      ),
  })
  .superRefine((input, ctx) => {
    if (input.status === "Paused" && input.entityType !== "adGroup") {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: `TTD has no paused state for ${input.entityType}. To stop delivery, pause its ad groups (entityType "adGroup").`,
      });
    }
  })
  .describe("Parameters for bulk status update");

export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    entityType: z.string(),
    targetStatus: z.string(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          entityId: z.string(),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-entity results. An applied row lists the status field it wrote under `changed` (`IsEnabled` for an ad group's pause or resume, else `Availability`; `new` from TTD's answer, no `previous` because the entity is not read before the write: a dry run shows it); a failed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, the status field it would change (`[]` when it already has the target value), or `error` when its id is invalid or it could not be read."
      ),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No statuses were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entity_statuses_updated` + scalar batch audit summary incl. target_status). Present on a confirmed execute. A bulk status change is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class; the governed result is the batch effect, not one entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TTD request stopped it (capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * The write outcome (#422): a failure before the TTD requests (capacity,
 * validation, a declined or unanswerable confirmation) is a refusal with
 * evidence; the batch's own outcome follows from its rows (`bulkWriteOutcome`); a
 * dry run states none.
 */
export async function bulkUpdateStatusLogic(
  input: BulkStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkStatusOutput> {
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateStatus(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateStatus(
  input: BulkStatusInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BulkStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  // One partial PUT per id, one token each on `ttd:client:{quotaClient}`
  // (TtdService.bulkUpdateStatus → writeStatusFields). A dry run reads each id
  // instead, also one token each.
  const { ttdService } = resolveSessionServices(sdkContext);
  const capacityCheck = ttdService.bulkCapacityCheck(TOOL_NAME, input.entityIds.length, [1]);

  if (input.dry_run === true) {
    const { dryRun, projectedRows } = await buildBulkEffectDryRun(
      input,
      bulkCapacityDryRunErrors([capacityCheck]),
      ttdService,
      context
    );
    return {
      confirmed: true,
      entityType: input.entityType,
      targetStatus: input.status,
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the
  // confirmation prompt and before any upstream call.
  assertBulkCapacityAll([capacityCheck]);

  const confirmed = await elicitBulkStatusChangeConfirmation({
    count: input.entityIds.length,
    entityLabel: input.entityType,
    targetStatus: input.status,
    // A terminal target is confirmed as irreversible: refused with no channel.
    irreversible: isTerminalStatusValue(TERMINAL_STATUS_VALUES, input.status),
    impactPreview: input.entityIds,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      entityType: input.entityType,
      targetStatus: input.status,
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  markDispatched();
  const { results } = await ttdService.bulkUpdateStatus(
    input.entityType as TtdEntityType,
    input.entityIds,
    input.status as "Available" | "Paused" | "Archived",
    context
  );

  const succeeded = results.filter((r) => r.success).length;
  const failureCount = input.entityIds.length - succeeded;
  const statusFields = Object.keys(
    ttdStatusFields(input.entityType as TtdEntityType, input.status)
  );

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      succeeded,
      failed: failureCount,
      partial_success: succeeded > 0 && failureCount > 0,
      target_status: input.status,
    },
  };

  return {
    confirmed: true,
    entityType: input.entityType,
    targetStatus: input.status,
    totalRequested: input.entityIds.length,
    successCount: succeeded,
    failureCount,
    // A row reports the status field it wrote, not the entity (#514).
    results: results.map((r) => ({
      entityId: r.entityId,
      success: r.success,
      ...(r.success ? buildWrittenValues(r.entity, statusFields) : {}),
      error: r.error,
      outcome: r.outcome,
    })),
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Effect dry-run for `bulk_update_status`. Validates the batch (every entity ID
 * must be non-empty), reads each valid entity (GET only, the read the execute
 * path makes before its PUT) to project its status change (`projectedRows`),
 * and projects the would-be effect (an N-entity status change to one target
 * status). TTD has no native bulk validate, so validation and the effect are
 * symbolic. A batch the rate limiter would refuse is not read.
 */
async function buildBulkEffectDryRun(
  input: BulkStatusInput,
  capacityErrors: DryRunValidationError[],
  ttdService: ReturnType<typeof resolveSessionServices>["ttdService"],
  context: RequestContext
): Promise<{ dryRun: EffectDryRunResult; projectedRows: BulkProjectedRow[] }> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const projectedRows: BulkProjectedRow[] = [];
  const target = ttdStatusFields(input.entityType as TtdEntityType, input.status);
  for (const [i, id] of input.entityIds.entries()) {
    if (!id || id.trim().length === 0) {
      const message = `entityIds[${i}] must be a non-empty entity ID`;
      validationErrors.push({ code: "INVALID_ENTITY_ID", message, field: `entityIds.${i}` });
      projectedRows.push({ index: i, projected: true, error: message });
      continue;
    }
    if (capacityErrors.length > 0) {
      projectedRows.push({
        index: i,
        entityId: id,
        projected: true,
        error: "not read: the batch exceeds the rate limiter's capacity",
      });
      continue;
    }
    try {
      const current = await ttdService.getEntity(input.entityType as TtdEntityType, id, context);
      projectedRows.push({
        index: i,
        entityId: id,
        projected: true,
        ...buildChangedValues(current, target, Object.keys(target)),
      });
    } catch (err: any) {
      const message = `Could not read ${input.entityType} ${id}: ${err?.message ?? String(err)}`;
      validationErrors.push({ code: "ENTITY_READ_FAILED", message, field: `entityIds.${i}` });
      projectedRows.push({ index: i, entityId: id, projected: true, error: message });
    }
  }

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      target_status: input.status,
    },
  };

  const dryRun = assertGovernedEffectDryRun(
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
  return { dryRun, projectedRows };
}

export function bulkUpdateStatusResponseFormatter(result: BulkStatusOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk status change of ${String(n)} ${result.entityType}(s) to ${result.targetStatus} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No statuses were changed.` +
          (errs ? `\n${errs}` : "") +
          ((result.projectedRows ?? []).length > 0
            ? `\n\nProjected changes (NOT applied; a preview only):\n${JSON.stringify(result.projectedRows, null, 2)}`
            : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Bulk status update of ${result.totalRequested} ${result.entityType}(s) cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk status update → ${result.targetStatus} for ${result.entityType}: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed\n\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const bulkUpdateStatusTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkUpdateStatusInputSchema,
  outputSchema: BulkUpdateStatusOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.bulk_update_status.v1",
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
      label: "Pause multiple ad groups",
      input: {
        entityType: "adGroup",
        entityIds: ["adg111aaa", "adg222bbb", "adg333ccc"],
        status: "Paused",
      },
    },
    {
      label: "Resume (switch on) multiple ad groups",
      input: {
        entityType: "adGroup",
        entityIds: ["adg111aaa", "adg222bbb"],
        status: "Available",
      },
    },
    {
      label: "Archive a set of creatives",
      input: {
        entityType: "creative",
        entityIds: ["cre001xyz", "cre002xyz"],
        status: "Archived",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
