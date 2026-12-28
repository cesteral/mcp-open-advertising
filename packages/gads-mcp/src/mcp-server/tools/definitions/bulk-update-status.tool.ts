// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getEntityConfig,
  getStatusCapableEntityTypeEnum,
  type GAdsEntityType,
} from "../utils/entity-mapping.js";
import { isStatusEntityId } from "../../../services/gads/gads-service.js";
import { addParentValidationIssue } from "../utils/parent-id-validation.js";
import {
  BulkProjectedRowSchema,
  batchedEntityReader,
  buildAcceptedValues,
  buildReadChangedValues,
  formatProjectedRows,
  formatRowChanges,
  projectBulkRows,
  rowChangedValuesShape,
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
  bulkRowOutcomeSchema,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { gadsPartialFailureWriteOutcomeOptions } from "../../../services/gads/write-outcome.js";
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

const TOOL_NAME = "gads_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update Google Ads Entity Status";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the status for multiple Google Ads entities of the same type.

**Supported entity types:** ${getStatusCapableEntityTypeEnum().join(", ")}

**Available statuses:**
- \`ENABLED\` — active and eligible for delivery
- \`PAUSED\` — temporarily stopped (can be re-enabled)
- \`REMOVED\` — permanently removed (cannot be un-removed)

Use this tool for batch pause/resume operations across campaigns, ad groups, or ads.

Each applied row lists the status it wrote under \`changed\`. Preview change reads the entities with one GAQL query and lists each one's current and new status under \`projectedRows\`.

**Composite entityId required for:** \`ad\` → use \`{adGroupId}~{adId}\`, \`keyword\` → use \`{adGroupId}~{criterionId}\`. Other entity types use simple IDs.`;

const MAX_ENTITIES = 100;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z
      .enum(getStatusCapableEntityTypeEnum())
      .describe("Type of entities to update (only types with a status field)"),
    customerId: CustomerIdSchema,
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_ENTITIES)
      .describe("Array of entity IDs to update (max 100)"),
    status: z.enum(["ENABLED", "PAUSED", "REMOVED"]).describe("New entity status"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (one GAQL query, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation. No statuses are changed."
      ),
  })
  .superRefine((input, ctx) => {
    addParentValidationIssue(
      ctx,
      input.entityType as GAdsEntityType,
      input as Record<string, unknown>,
      [],
      { validateCompositeIds: true }
    );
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
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (decided before any request) or `unknown` (a failure Google Ads reports in a 2xx partial-failure answer, a timeout, a lost reply, a 5xx, any 4xx). Treat `unknown` as possibly applied."
          ),
          error: z.string().optional(),
        })
      )
      .describe(
        "Per-entity outcome, in request order. An applied row lists `status` under `changed` with its new value (no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, `status` with its current and new value (`changed`; `[]` when it already has the target status), or `error` when it was not found or could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Google Ads request stopped it (validation, a declined confirmation), otherwise `unknown`: read each row's `outcome`. A row Google Ads reports as failed in a 2xx partial-failure answer is `unknown`, never `applied`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

export async function bulkUpdateStatusLogic(
  input: BulkStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch, read the entities and project the
  // would-be effect. No confirmation prompt, no write.
  if (input.dry_run === true) {
    const { gadsService } = resolveSessionServices(sdkContext);
    const entityType = input.entityType as GAdsEntityType;
    const read = batchedEntityReader({
      ids: input.entityIds.filter((id, i) => entityIdErrors(input.entityType, id, i).length === 0),
      size: MAX_ENTITIES,
      readChunk: (ids) => gadsService.readStatuses(entityType, input.customerId, ids, context),
      label: getEntityConfig(entityType).gaqlResource,
    });
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((id, i) => ({
        entityId: id,
        invalid: entityIdErrors(input.entityType, id, i)[0]?.message,
        errorField: `entityIds.${i}`,
        read: async () =>
          buildReadChangedValues({ status: await read(id) }, { status: input.status }, ["status"]),
      }))
    );
    const dryRun = buildBulkEffectDryRun(input, readErrors);
    return {
      confirmed: true,
      entityType: input.entityType,
      targetStatus: input.status,
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      projectedRows,
      dispatchedCapability,
    };
  }

  // The write outcome (#444): a decline or a failure before the :mutate request
  // is a refusal with evidence; each row states its own outcome and the batch's
  // follows from its rows (`bulkWriteOutcome`).
  // The :mutate is sent with `partialFailure: true`, so an error answer to it is
  // never a refusal (docs/write-outcome.md).
  return withWriteFailureOutcome(gadsPartialFailureWriteOutcomeOptions, async (markDispatched) => {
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

    const { gadsService } = resolveSessionServices(sdkContext);

    markDispatched();
    const answer = await gadsService.bulkUpdateStatus(
      input.entityType as GAdsEntityType,
      input.customerId,
      input.entityIds,
      input.status as "ENABLED" | "PAUSED" | "REMOVED",
      context
    );
    // An applied row reports the status it wrote (#514).
    const results = answer.results.map((r) =>
      r.success ? { ...r, ...buildAcceptedValues(undefined, { status: input.status }) } : r
    );

    const succeeded = results.filter((r) => r.success).length;
    const failureCount = input.entityIds.length - succeeded;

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
      results,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(results),
    };
  });
}

function entityIdErrors(entityType: string, id: string, i: number): DryRunValidationError[] {
  if (isStatusEntityId(entityType as GAdsEntityType, id)) return [];
  return [
    {
      code: "INVALID_ENTITY_ID",
      message: `entityIds[${i}] is not a valid ${entityType} ID: "${id}"`,
      field: `entityIds.${i}`,
    },
  ];
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must have its type's form) and projects the would-be effect (an N-entity
 * status change to one target status). Google Ads has no native bulk validate
 * for this path, so both axes are symbolic. Pure (no I/O): `readErrors` carries
 * what the read found.
 */
function buildBulkEffectDryRun(
  input: BulkStatusInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...input.entityIds.flatMap((id, i) => entityIdErrors(input.entityType, id, i)),
    ...readErrors,
  ];

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      target_status: input.status,
    },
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

function formatRow(r: BulkStatusOutput["results"][number]): string {
  return r.success
    ? `  ${r.entityId}: SUCCESS (${formatRowChanges(r)})`
    : `  ${r.entityId}: FAILED (${r.outcome}) - ${r.error}`;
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
          formatProjectedRows(result.projectedRows) +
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
      text: `Bulk status update → ${result.targetStatus} for ${result.entityType}: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed\n\n${result.results.map(formatRow).join("\n")}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "google_ads.bulk_update_status.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Pause a single campaign",
      input: {
        entityType: "campaign",
        customerId: "1234567890",
        entityIds: ["9876543210"],
        status: "PAUSED",
      },
    },
    {
      label: "Pause multiple ad groups",
      input: {
        entityType: "adGroup",
        customerId: "1234567890",
        entityIds: ["1111111111", "2222222222", "3333333333"],
        status: "PAUSED",
      },
    },
    {
      label: "Re-enable paused ads",
      input: {
        entityType: "ad",
        customerId: "1234567890",
        entityIds: ["5555555555~7777777777", "5555555555~8888888888"],
        status: "ENABLED",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  // Per-item error text from the platform. A failed read puts it in $.projectedRows and $.dryRun.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.dryRun", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
