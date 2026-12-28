// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  getEntityConfig,
  getEntityTypeEnum,
  type TikTokEntityType,
} from "../utils/entity-mapping.js";
import {
  BulkProjectedRowSchema,
  batchedEntityReader,
  bulkRowOutcomeSchema,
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
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { tiktokWriteOutcomeOptions } from "../../../services/tiktok/write-outcome.js";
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

const TOOL_NAME = "tiktok_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "TikTok Bulk Status Update";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the status of TikTok Ads entities.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Operation status values:**
- **ENABLE** — Activate entities
- **DISABLE** — Pause entities
- **DELETE** — Delete entities (irreversible)

TikTok's status update API accepts an array of IDs in a single request.

Each applied row lists the status it wrote under \`changed\`. Preview change reads the entities and lists
each one's current and new status under \`projectedRows\`.`;

const MAX_ENTITIES = 20;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    advertiserId: z
      .string()
      .min(1)
      .describe(
        "TikTok Advertiser ID (informational — the session-bound advertiser from authentication is used for API calls)"
      ),
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_ENTITIES)
      .describe("Array of entity IDs to update (max 20)"),
    operationStatus: z.enum(["ENABLE", "DISABLE", "DELETE"]).describe("Target status to apply"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (one GET, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation. No statuses are changed."
      ),
  })
  .describe("Parameters for bulk status update of TikTok Ads entities");

export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z
      .array(
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (TikTok definitively rejected the request) or `unknown` (the change may have been applied). One request carries the whole batch, so its rows share one outcome."
          ),
        })
      )
      .describe(
        "Per-entity outcome, in request order. An applied row lists `operation_status` under `changed` with its new value (no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, `operation_status` with its current and new value (`changed`; `[]` when it already has the target status; a deleted entity reads as `DELETE`), or `error` when it could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TikTok request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * The write outcome (#422): a failure before the TikTok requests (validation,
 * capacity, a declined or unanswerable confirmation) is a refusal with evidence;
 * the batch's own outcome follows from its rows (`bulkWriteOutcome`); a dry run
 * states none.
 */
export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(tiktokWriteOutcomeOptions, (markDispatched) =>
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

  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  const entityType = input.entityType as TikTokEntityType;

  // Symbolic dry-run: validate the batch, read the entities and project the
  // would-be effect. No confirmation prompt, no write.
  if (input.dry_run === true) {
    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");
    const read = batchedEntityReader({
      ids: input.entityIds.filter((id) => id.trim()),
      size: MAX_ENTITIES,
      readChunk: (ids) => tiktokService.getEntitiesByIds(entityType, ids, context),
      label: getEntityConfig(entityType).displayName,
    });
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((id, i) => ({
        entityId: id,
        invalid: entityIdErrors(id, i)[0]?.message,
        errorField: `entityIds.${i}`,
        read: async () =>
          buildReadChangedValues(
            { operation_status: currentStatus(await read(id)) },
            { operation_status: input.operationStatus },
            ["operation_status"]
          ),
      }))
    );
    const dryRun = buildBulkEffectDryRun(input, readErrors);
    return {
      confirmed: true,
      // The batch size, as on every other path (fleet review 2026-09, tiktok #28).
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

  const confirmed = await elicitBulkStatusChangeConfirmation({
    count: input.entityIds.length,
    entityLabel: input.entityType,
    targetStatus: input.operationStatus,
    // A terminal target is confirmed as irreversible: refused with no channel.
    irreversible: isTerminalStatusValue(TERMINAL_STATUS_VALUES, input.operationStatus),
    impactPreview: input.entityIds,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  markDispatched();
  const result = await tiktokService.bulkUpdateStatus(
    entityType,
    input.entityIds,
    input.operationStatus,
    context
  );
  // An applied row reports the status it wrote (#514).
  const results = result.results.map((r) =>
    r.success
      ? { ...r, ...buildAcceptedValues(undefined, { operation_status: input.operationStatus }) }
      : r
  );

  const successCount = result.results.filter((r) => r.success).length;
  const failureCount = input.entityIds.length - successCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
      target_status: input.operationStatus,
    },
  };

  return {
    confirmed: true,
    totalRequested: input.entityIds.length,
    successCount,
    failureCount,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(result.results),
  };
}

/**
 * The entity's status in the terms the write takes. A deleted entity keeps its
 * last `operation_status` and says so in `secondary_status` (`*_STATUS_DELETE`).
 */
function currentStatus(entity: Record<string, unknown>): unknown {
  return String(entity.secondary_status ?? "").endsWith("_STATUS_DELETE")
    ? "DELETE"
    : entity.operation_status;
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
 * status change to one target status). TikTok has no native bulk validate, so
 * both axes are symbolic. Pure (no I/O): `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...input.entityIds.flatMap(entityIdErrors),
    ...readErrors,
  ];

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      target_status: input.operationStatus,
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
  const lines: string[] = [
    `Status updates: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`,
    "",
  ];

  for (const r of result.results) {
    if (r.success) {
      lines.push(`  ${r.entityId}: SUCCESS (${formatRowChanges(r)})`);
    } else {
      lines.push(`  ${r.entityId}: FAILED - ${r.error}`);
    }
  }

  lines.push("", `Timestamp: ${result.timestamp}`);

  return [{ type: "text" as const, text: lines.join("\n") }];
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
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "tiktok.bulk_update_status.v1",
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
        advertiserId: "1234567890",
        entityIds: ["1800111111111", "1800222222222"],
        operationStatus: "DISABLE",
      },
    },
    {
      label: "Enable multiple ad groups",
      input: {
        entityType: "adGroup",
        advertiserId: "1234567890",
        entityIds: ["1700111111111"],
        operationStatus: "ENABLE",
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
