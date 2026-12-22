// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { withPinterestWriteOutcome } from "../../../services/pinterest/write-outcome.js";
import {
  assertPinterestBulkCapacity,
  pinterestBulkBuckets,
  pinterestBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { getEntityTypeEnum, type PinterestEntityType } from "../utils/entity-mapping.js";
import {
  elicitBulkStatusChangeConfirmation,
  isTerminalStatusValue,
  terminalStatusValuesFor,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildAcceptedValues,
  buildChangedValues,
  projectBulkRows,
  formatProjectedRows,
  formatRowChanges,
} from "@cesteral/shared";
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

const TOOL_NAME = "pinterest_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Pinterest Bulk Status Update";
const EFFECT_KIND = "entity_statuses_updated";
/**
 * Entity types with a status. A creative is a Pin, and the v5.28.0 spec's
 * `Pin` / `PinUpdate` have no `status` field (pinterest #10), so it is not
 * offered.
 */
const STATUS_ENTITY_TYPES = getEntityTypeEnum().filter((t) => t !== "creative") as [
  string,
  ...string[],
];

const TOOL_DESCRIPTION = `Batch update the status of Pinterest Ads entities.

**Supported entity types:** ${STATUS_ENTITY_TYPES.join(", ")} (a creative is a Pin, which has no status)

**Operation status values:**
- **ACTIVE** — Activate entities
- **PAUSED** — Pause entities
- **ARCHIVED** — Archive entities (soft-delete)

Each id is sent as its own PATCH (a one-item batch), so every id gets its own success or error; Pinterest answers a rejected item with HTTP 200 and per-item exceptions, which are reported as failures.

Each applied row lists the status it wrote (\`changed\`). Preview change reads each entity and lists the change with its previous value under \`projectedRows\`.`;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(STATUS_ENTITY_TYPES).describe("Type of entities to update"),
    adAccountId: z.string().min(1).describe("Pinterest Advertiser ID"),
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe("Array of entity IDs to update (max 20)"),
    operationStatus: z.enum(["ACTIVE", "PAUSED", "ARCHIVED"]).describe("Target status to apply"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation or writing. No statuses are changed."
      ),
  })
  .describe("Parameters for bulk status update of Pinterest Ads entities");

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
          outcome: bulkRowOutcomeSchema,
        })
      )
      .describe(
        "Per-entity results. An applied row lists `status` under `changed` (`new` from Pinterest's answer; no `previous`, because the entity is not read before the write: a dry run shows it); a failed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, the status change (`[]` when it already has the target value), or `error` when its id is invalid or it could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Pinterest request stopped it (validation, capacity, account scope, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => 0);
  return withPinterestWriteOutcome((markDispatched) =>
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
  const { pinterestService, boundAdAccountId } = resolveSessionServices(sdkContext);

  // Dry run: validate the batch, read each entity and project the would-be
  // effect. No confirmation prompt, no write.
  if (input.dry_run === true) {
    assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");
    const capacityErrors = pinterestBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.entityIds.length,
      pinterestBulkBuckets.perItemWrite(pinterestService.quotaScope, input.adAccountId),
      "entityIds"
    );
    const target = { status: input.operationStatus };
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((entityId, i) => ({
        entityId,
        invalid: entityId.trim() ? undefined : `entityIds[${i}] must be a non-empty entity ID`,
        errorField: `entityIds.${i}`,
        read: async () => {
          const current = await pinterestService.getEntity(
            input.entityType as PinterestEntityType,
            { adAccountId: input.adAccountId },
            entityId,
            context
          );
          return buildChangedValues(current, target, ["status"]);
        },
      })),
      capacityErrors.length ? "not read: the batch exceeds the rate limiter's capacity" : undefined
    );
    const dryRun = buildBulkEffectDryRun(input, [...capacityErrors, ...readErrors]);
    return {
      confirmed: true,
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

  // Scope-check BEFORE the capacity check and the confirmation prompt, so a
  // user is never asked to confirm a call that then fails on an account
  // mismatch (fleet review 2026-09, pinterest #24).
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first write.
  assertPinterestBulkCapacity(
    TOOL_NAME,
    input.entityIds.length,
    pinterestBulkBuckets.perItemWrite(pinterestService.quotaScope, input.adAccountId)
  );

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

  markDispatched();
  const result = await pinterestService.bulkUpdateStatus(
    input.entityType as PinterestEntityType,
    { adAccountId: input.adAccountId },
    input.entityIds,
    input.operationStatus,
    context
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
    // A row reports the status it wrote, not the entity (#514).
    results: result.results.map((r) => ({
      entityId: r.entityId,
      success: r.success,
      ...(r.success ? buildAcceptedValues(r.entity, { status: input.operationStatus }) : {}),
      error: r.error,
      outcome: r.outcome,
    })),
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(result.results),
  };
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must be non-empty) and projects the would-be effect (an N-entity
 * status change to one target status). Pinterest has no native bulk validate, so
 * both axes are symbolic. Pure (no I/O):
 * `errors` carries what the capacity check and the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  errors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...errors];
  input.entityIds.forEach((id, i) => {
    if (!id || id.trim().length === 0) {
      validationErrors.push({
        code: "INVALID_ENTITY_ID",
        message: `entityIds[${i}] must be a non-empty entity ID`,
        field: `entityIds.${i}`,
      });
    }
  });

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
      lines.push(`  ${r.entityId}: SUCCESS ${formatRowChanges(r)}`.trimEnd());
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
      platform: "pinterest",
      contractPlatformSlug: "pinterest",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "pinterest.bulk_update_status.v1",
      // States what the write did on every answer of a real write (#422, #444).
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
        adAccountId: "1234567890",
        entityIds: ["1800111111111", "1800222222222"],
        operationStatus: "PAUSED",
      },
    },
    {
      label: "Enable multiple ad groups",
      input: {
        entityType: "adGroup",
        adAccountId: "1234567890",
        entityIds: ["1700111111111"],
        operationStatus: "ACTIVE",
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
