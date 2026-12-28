// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMetaBulkCapacity,
  metaBulkBuckets,
  metaBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { getEntityTypeEnum, type MetaEntityType } from "../utils/entity-mapping.js";
import { readMetaChanges } from "../utils/preview-read.js";
import {
  BulkProjectedRowSchema,
  buildAcceptedValues,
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
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  bulkRowOutcomeSchema,
} from "@cesteral/shared";
import { metaWriteOutcomeOptions } from "../../../services/meta/write-outcome.js";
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

const TOOL_NAME = "meta_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update Meta Ads Entity Status";
const TOOL_DESCRIPTION = `Batch update status for multiple Meta Ads entities.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Valid statuses:** ACTIVE, PAUSED, ARCHIVED

**Gotchas:**
- Can't ARCHIVE entities with active children.
- ARCHIVED is permanent and cannot be reversed.
- Max 50 entities per call.
- Each update consumes 3x rate limit tokens (write operation).

Each applied row lists the status it wrote under \`changed\`. Preview change reads each entity and lists
its current and new status under \`projectedRows\`: one read per entity, on the same rate limit as the
update, so a large batch can need a pause before it is applied.`;

const EFFECT_KIND = "entity_statuses_updated";

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z
      .enum(getEntityTypeEnum())
      .optional()
      .describe(
        "Type of entities to update (optional — for informational purposes only, not used in API call)"
      ),
    entityIds: z.array(z.string()).min(1).max(50).describe("Entity IDs to update (max 50)"),
    status: z.enum(["ACTIVE", "PAUSED", "ARCHIVED"]).describe("Target status"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation or writing. No statuses are changed."
      ),
  })
  .describe("Parameters for bulk status update");

export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema,
        })
      )
      .describe(
        "Per-entity outcome, in request order. An applied row lists `status` under `changed` with its new value (no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, `status` with its current and new value (`changed`; `[]` when it already has the target status), or `error` when it could not be read."
      ),
    successCount: z.number(),
    failureCount: z.number(),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Graph request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * The write outcome (#422): a failure before the Graph requests (validation,
 * capacity, a declined or unanswerable confirmation) is a refusal with
 * evidence; the batch's own outcome follows from its rows (`bulkWriteOutcome`);
 * a dry run states none.
 */
export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(metaWriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateStatus(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateStatus(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BulkUpdateStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The capacity projection (dry run and execute) reads this session's own
  // limiter buckets, so the session is resolved first; with no session a dry
  // run fails as the real call would.
  const { metaService } = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch, read each entity and project the
  // would-be effect. No confirmation prompt, no write.
  if (input.dry_run === true) {
    const capacityErrors = metaBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.entityIds.length,
      metaBulkBuckets.bulkUpdate(metaService.quotaScope),
      "entityIds"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((id, i) => ({
        entityId: id,
        invalid: entityIdErrors(id, i)[0]?.message,
        errorField: `entityIds.${i}`,
        read: () =>
          readMetaChanges(
            metaService,
            input.entityType as MetaEntityType | undefined,
            id,
            { status: input.status },
            context
          ),
      })),
      capacityErrors.length > 0
        ? "not read: the batch exceeds the rate limiter's capacity"
        : undefined
    );
    const dryRun = buildBulkEffectDryRun(input, [...capacityErrors, ...readErrors]);
    return {
      confirmed: true,
      results: [],
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dryRun,
      projectedRows,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first write.
  assertMetaBulkCapacity(
    TOOL_NAME,
    input.entityIds.length,
    metaBulkBuckets.bulkUpdate(metaService.quotaScope)
  );

  const confirmed = await elicitBulkStatusChangeConfirmation({
    count: input.entityIds.length,
    entityLabel: input.entityType ?? "entity",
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
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  markDispatched();
  const result = await metaService.bulkUpdateStatus(input.entityIds, input.status, context);
  // An applied row reports the status it wrote (#514).
  const results = result.results.map((r) =>
    r.success ? { ...r, ...buildAcceptedValues(undefined, { status: input.status }) } : r
  );

  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.length - successCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType ?? "entity",
      requested: input.entityIds.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
      target_status: input.status,
    },
  };

  return {
    confirmed: true,
    results,
    successCount,
    failureCount,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

function entityIdErrors(id: string, i: number): DryRunValidationError[] {
  if (id && id.trim().length > 0) return [];
  return [
    {
      code: "INVALID_ENTITY_ID",
      message: `entityIds[${i}] must be a non-empty entity ID`,
      field: `entityIds.${i}`,
    },
  ];
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must be non-empty) and projects the would-be effect (an N-entity
 * status change to one target status). Meta has no native bulk validate, so both
 * axes are symbolic. Pure (no I/O): `foundErrors` carries what the capacity
 * check and the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  foundErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...foundErrors,
    ...input.entityIds.flatMap(entityIdErrors),
  ];

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType ?? "entity",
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

function formatRow(r: BulkUpdateStatusOutput["results"][number]): string {
  return r.success
    ? `  ${r.entityId}: SUCCESS (${formatRowChanges(r)})`
    : `  ${r.entityId}: FAILED (${r.outcome}) - ${r.error}`;
}

export function bulkUpdateStatusResponseFormatter(
  result: BulkUpdateStatusOutput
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
          formatProjectedRows(result.projectedRows) +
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
  return [
    {
      type: "text" as const,
      text: `Bulk status update: ${result.successCount} succeeded, ${result.failureCount} failed\n\n${result.results.map(formatRow).join("\n")}\n\nTimestamp: ${result.timestamp}`,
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
    idempotentHint: true,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "meta_ads",
      contractPlatformSlug: "meta",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "meta.bulk_update_status.v1",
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
      label: "Pause multiple campaigns",
      input: {
        entityType: "campaign",
        entityIds: ["23456789012345", "23456789012346"],
        status: "PAUSED",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  // A failed read's platform error text is in $.projectedRows and $.dryRun.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.dryRun", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
