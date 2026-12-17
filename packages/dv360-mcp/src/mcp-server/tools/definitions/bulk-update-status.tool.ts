// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import { getEntityExamplesByCategory } from "../utils/entity-examples.js";
import { addIdValidationIssues } from "../utils/parent-id-validation.js";
import {
  BulkOperationResultWithOutcomeSchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  elicitBulkStatusChangeConfirmation,
  isTerminalStatusValue,
  terminalStatusValuesFor,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
} from "@cesteral/shared";
import {
  dv360WriteOutcomeOptions,
  dv360RowFailureOutcome,
} from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  BulkProjectedRow,
  ChangedValue,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_TITLE = "Bulk Update Entity Status";

// Generate dynamic description with status examples
function generateStatusToolDescription(): string {
  const statusExamples = getEntityExamplesByCategory("lineItem", "status");

  let description = `Batch update entity status (active/paused) for multiple entities in a single operation (Tier 2 workflow tool).

**Important Notes:**
- Valid statuses: ENTITY_STATUS_ACTIVE, ENTITY_STATUS_PAUSED, ENTITY_STATUS_ARCHIVED. ENTITY_STATUS_DRAFT is not offered: an insertion order or line item cannot be changed back to DRAFT from any other status, and a campaign never takes it.
- Cannot unarchive once archived (status change is irreversible)
- Pausing a campaign or insertion order does not change its children's status; the children keep their own status but cannot spend while the parent is not active

**Common Status Operations:**`;

  statusExamples.forEach((ex) => {
    description += `\n- ${ex.operation}: ${ex.notes}`;
  });

  return description;
}

const TOOL_DESCRIPTION = generateStatusToolDescription();

/**
 * Input schema for bulk update status tool
 */
export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z
      .enum(["campaign", "insertionOrder", "lineItem", "adGroup"])
      .describe("Type of entities to update"),
    advertiserId: z
      .string()
      .min(1)
      .describe("Advertiser ID (required for campaign, insertionOrder, lineItem, adGroup)"),
    entityIds: z.array(z.string()).min(1).max(50).describe("List of entity IDs to update (max 50)"),
    status: z
      .enum(["ENTITY_STATUS_ACTIVE", "ENTITY_STATUS_PAUSED", "ENTITY_STATUS_ARCHIVED"])
      .describe("Target entity status"),
    reason: z.string().optional().describe("Reason for status change (audit trail)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) without prompting for confirmation or calling the DV360 API. No statuses are changed."
      ),
  })
  .superRefine((input, ctx) => {
    addIdValidationIssues(ctx, {
      entityType: input.entityType,
      input: input as Record<string, unknown>,
      operation: "update",
      requireEntityId: false,
      path: ["advertiserId"],
    });
  })
  .describe("Parameters for bulk status update");

/**
 * Output schema for bulk update status tool
 */
export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.extend({
          entityId: z.string(),
          advertiserId: z.string().optional(),
          entityType: z.string().optional(),
          entityName: z.string().optional(),
          previousStatus: z.string().optional(),
          newStatus: z.string().optional(),
          statusChanged: z.boolean().optional(),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Canonical per-item result array. An applied row lists `entityStatus` under `changed` (previous from the read, new from DV360's answer), `[]` when the entity already had the target status; a failed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, the `entityStatus` change it would make (`[]` when it already has the target status), or `error` when it could not be read or its id is invalid."
      ),
    successful: z
      .array(
        z.object({
          advertiserId: z.string(),
          entityType: z.string(),
          entityId: z.string(),
          entityName: z.string().optional(),
          previousStatus: z.string(),
          newStatus: z.string(),
          statusChanged: z.boolean().describe("Indicates whether an update was required"),
        })
      )
      .describe("Successfully updated entities"),
    failed: z
      .array(
        z.object({
          advertiserId: z.string(),
          entityType: z.string(),
          entityId: z.string(),
          entityName: z.string().optional(),
          error: z.string(),
        })
      )
      .describe("Failed updates with error messages"),
    totalRequested: z.number().describe("Total updates requested"),
    successCount: z.number().describe("Total successful updates"),
    failureCount: z.number().describe("Total failed updates"),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any DV360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * Bulk update status tool logic
 */
export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  // The write outcome (#422): a failure before the first DV360 write request
  // (validation, capacity, a declined or unanswerable confirmation) is a
  // refusal with evidence; the batch's own outcome follows from its rows
  // (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext);
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, () =>
    runBulkUpdateStatus(input, context, sdkContext)
  );
}

async function runBulkUpdateStatus(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined
): Promise<BulkUpdateStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  // Per entity: GET (1 token) then PATCH with the fetched entity passed through
  // (1 token), both on `dv360:${advertiserId}`. The PATCH is skipped for an
  // entity already in the target status; the projection assumes it is not.
  const { dv360Service } = resolveSessionServices(sdkContext);
  const capacityChecks = dv360Service.bulkCapacityChecks(
    TOOL_NAME,
    input.entityIds.map(() => input.advertiserId),
    [1, 1]
  );

  if (input.dry_run === true) {
    const { dryRun, projectedRows } = await buildBulkEffectDryRun(
      input,
      bulkCapacityDryRunErrors(capacityChecks),
      dv360Service,
      context
    );
    return {
      confirmed: true,
      results: [],
      projectedRows,
      successful: [],
      failed: [],
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the
  // confirmation prompt and before any upstream call.
  assertBulkCapacityAll(capacityChecks);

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
      results: [],
      successful: [],
      failed: [],
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const advertiserId = input.advertiserId;

  const successful: Array<{
    advertiserId: string;
    entityType: string;
    entityId: string;
    entityName?: string;
    previousStatus: string;
    newStatus: string;
    statusChanged: boolean;
    changed: ChangedValue[];
  }> = [];
  const failed: Array<{
    advertiserId: string;
    entityType: string;
    entityId: string;
    entityName?: string;
    error: string;
  }> = [];
  // The outcome of each failed row, parallel to `failed`.
  const failedOutcomes: Array<"refused" | "unknown"> = [];

  // Process each entity
  for (const entityId of input.entityIds) {
    let entityName: string | undefined;
    // Whether this row's write request was about to leave: the read of the
    // entity before it sends nothing that changes DV360.
    let dispatched = false;
    try {
      const entityIds: Record<string, string> = {
        advertiserId,
        [`${input.entityType}Id`]: entityId,
      };

      // Get current entity to extract previous status
      const currentEntity = (await dv360Service.getEntity(
        input.entityType,
        entityIds,
        context
      )) as any;

      entityName =
        (currentEntity.displayName as string | undefined) ||
        (currentEntity.name as string | undefined);

      const previousStatus = currentEntity.entityStatus || "ENTITY_STATUS_UNSPECIFIED";

      // Skip if already in target status
      if (previousStatus === input.status) {
        successful.push({
          advertiserId,
          entityType: input.entityType,
          entityId,
          entityName,
          previousStatus,
          newStatus: input.status,
          statusChanged: false,
          changed: [],
        });
        continue;
      }

      // Update status — pass currentEntity to avoid redundant GET inside updateEntity
      dispatched = true;
      const updated = await dv360Service.updateEntity(
        input.entityType,
        entityIds,
        {
          entityStatus: input.status,
        },
        "entityStatus",
        context,
        currentEntity as Record<string, unknown>
      );

      successful.push({
        advertiserId,
        entityType: input.entityType,
        entityId,
        entityName,
        previousStatus,
        newStatus: input.status,
        statusChanged: true,
        ...buildChangedValues(currentEntity, updated, ["entityStatus"]),
      });
    } catch (error: any) {
      failed.push({
        advertiserId,
        entityType: input.entityType,
        entityId,
        entityName,
        error: error.message || String(error),
      });
      failedOutcomes.push(dv360RowFailureOutcome(error, dispatched));
    }
  }

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      succeeded: successful.length,
      failed: failed.length,
      partial_success: successful.length > 0 && failed.length > 0,
      target_status: input.status,
      // Record the operator-supplied audit reason into the governed effect
      // summary (finding M1) so it survives into the tool response / audit log.
      ...(input.reason ? { reason: input.reason } : {}),
    },
  };

  const successfulOut = successful.map(({ changed: _changed, ...rest }) => rest);
  const results = [
    // A row already in the target status sent no write: its read shows the
    // requested state, so it is applied (`applied` exactly when `success`).
    ...successful.map((item) => ({
      entityId: item.entityId,
      success: true,
      outcome: "applied" as const,
      advertiserId: item.advertiserId,
      entityType: item.entityType,
      entityName: item.entityName,
      previousStatus: item.previousStatus,
      newStatus: item.newStatus,
      statusChanged: item.statusChanged,
      changed: item.changed,
    })),
    ...failed.map((item, i) => ({
      entityId: item.entityId,
      success: false,
      outcome: failedOutcomes[i],
      error: item.error,
      advertiserId: item.advertiserId,
      entityType: item.entityType,
      entityName: item.entityName,
    })),
  ];

  return {
    confirmed: true,
    results,
    successful: successfulOut,
    failed,
    totalRequested: input.entityIds.length,
    successCount: successful.length,
    failureCount: failed.length,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must be non-empty and numeric), reads each valid entity the way
 * the execute path does, and projects its `entityStatus` change
 * (`projectedRows`) and the would-be effect (an N-entity status change to one
 * target status). DV360 has no native bulk validate, so both axes are
 * symbolic. The only I/O is one read per valid entity, which the capacity
 * check already counts; a batch the limiter refuses is not read.
 */
async function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  capacityErrors: DryRunValidationError[],
  dv360Service: ReturnType<typeof resolveSessionServices>["dv360Service"],
  context: RequestContext
): Promise<{ dryRun: EffectDryRunResult; projectedRows: BulkProjectedRow[] }> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const projectedRows: BulkProjectedRow[] = [];
  for (const [i, id] of input.entityIds.entries()) {
    const trimmed = (id ?? "").trim();
    if (trimmed.length === 0) {
      const message = `entityIds[${i}] must be a non-empty entity ID`;
      validationErrors.push({ code: "INVALID_ENTITY_ID", message, field: `entityIds.${i}` });
      projectedRows.push({ index: i, projected: true, error: message });
      continue;
    }
    // DV360 resource IDs are numeric strings (P4). A non-numeric id passes the
    // non-empty check but 400/404s at execute — surface it in the preview so the
    // "would succeed" verdict matches what the API will accept. The target
    // `status` is already constrained to the valid entityStatus enum by the
    // input schema, so no re-check is needed for it.
    if (!/^\d+$/.test(trimmed)) {
      const message = `entityIds[${i}] "${id}" must be a numeric DV360 resource id`;
      validationErrors.push({ code: "INVALID_ENTITY_ID", message, field: `entityIds.${i}` });
      projectedRows.push({ index: i, entityId: id, projected: true, error: message });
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
      const current = (await dv360Service.getEntity(
        input.entityType,
        { advertiserId: input.advertiserId, [`${input.entityType}Id`]: id },
        context
      )) as Record<string, unknown>;
      const previous = current.entityStatus ?? "ENTITY_STATUS_UNSPECIFIED";
      projectedRows.push({
        index: i,
        entityId: id,
        projected: true,
        ...buildChangedValues({ entityStatus: previous }, { entityStatus: input.status }, [
          "entityStatus",
        ]),
      });
    } catch (err: any) {
      const message = `Could not read ${input.entityType} ${id}: ${err?.message ?? String(err)}`;
      validationErrors.push({
        code: "ENTITY_READ_FAILED",
        message,
        field: `entityIds.${i}`,
      });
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

/**
 * Format response for MCP client
 */
export function bulkUpdateStatusResponseFormatter(
  result: BulkUpdateStatusOutput,
  input?: BulkUpdateStatusInput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    const status = result.dryRun.expectedEffect?.summary.target_status ?? "?";
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk status change of ${String(n)} entity(s) to ${String(status)} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No statuses were changed.` +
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
        text: `Bulk status update cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const summary = `Bulk status update completed: ${result.successCount}/${result.totalRequested} successful`;
  const successList =
    result.successful.length > 0
      ? `\n\nSuccessful updates:\n${JSON.stringify(result.successful, null, 2)}`
      : "";
  const failedList =
    result.failed.length > 0
      ? `\n\nFailed updates:\n${JSON.stringify(result.failed, null, 2)}`
      : "";

  // Add helpful note based on status
  let note = "";
  if (input?.status === "ENTITY_STATUS_ARCHIVED") {
    note = `\n\n⚠️  Warning: Archived entities cannot be reactivated. This change is irreversible.`;
  } else if (input?.status === "ENTITY_STATUS_PAUSED") {
    note = `\n\nNote: Paused entities can be reactivated later by setting status to ENTITY_STATUS_ACTIVE.`;
  }

  return [
    {
      type: "text" as const,
      text: `${summary}${successList}${failedList}${note}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

/**
 * Bulk Update Status Tool Definition
 */
export const bulkUpdateStatusTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkUpdateStatusInputSchema,
  outputSchema: BulkUpdateStatusOutputSchema,
  inputExamples: [
    {
      label: "Pause multiple line items",
      input: {
        entityType: "lineItem",
        advertiserId: "1234567",
        entityIds: ["5678901", "5678902", "5678903"],
        status: "ENTITY_STATUS_PAUSED",
        reason: "Budget review — pausing underperforming line items",
      },
    },
    {
      label: "Activate insertion orders",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567",
        entityIds: ["4445551", "4445552"],
        status: "ENTITY_STATUS_ACTIVE",
        reason: "Campaign launch — activating approved IOs",
      },
    },
    {
      label: "Archive a campaign",
      input: {
        entityType: "campaign",
        advertiserId: "1234567",
        entityIds: ["9876543"],
        status: "ENTITY_STATUS_ARCHIVED",
        reason: "End of flight — archiving completed campaign",
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "dv360.bulk_update_status.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  untrustedContent: {
    structuredPaths: [
      "$.results",
      "$.successful",
      "$.failed",
      "$.projectedRows",
      "$.writeOutcome.evidence",
    ],
    contentBlocks: [0],
  },
};
