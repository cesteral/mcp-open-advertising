// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { Cm360ProfileIdSchema, cm360EntityIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { CM360EntityType } from "../utils/entity-mapping.js";
import { assertCM360BulkCapacity, cm360BulkCapacityDryRunError } from "../utils/bulk-capacity.js";
import {
  McpError,
  JsonRpcErrorCode,
  elicitBulkStatusChangeConfirmation,
  isTerminalStatusValue,
  terminalStatusValuesFor,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  refusedBeforeDispatch,
  bulkWriteOutcome,
  withWriteFailureOutcome,
  BulkOperationResultWithOutcomeSchema,
} from "@cesteral/shared";
import { cm360WriteOutcomeOptions } from "../../../services/cm360/write-outcome.js";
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

const TOOL_NAME = "cm360_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update CM360 Entity Status";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the status of multiple CM360 entities.

Each entity is fetched and then written back whole (GET + PUT, because CM360's PUT replaces the entity), so every entity costs two calls. Calls are paced by the per-user rate limit (\`CM360_RATE_LIMIT_PER_MINUTE\`, default 5/min, shared by every profile of the authenticated user). A batch that cannot clear that limit within the 2-minute queue budget is refused before anything is sent, and the error carries \`itemsThatFit\` and \`retryAfterMs\`. At the default limit, 7 entities fit when nothing else is queued. Preview change checks a batch against that limit before anything is sent. The schema accepts up to 50 IDs.

Supported mappings:
- campaign: ACTIVE, ARCHIVED
- ad, creative: ACTIVE, ARCHIVED
- placement: ACTIVE, INACTIVE (or PAUSED), ARCHIVED, PERMANENTLY_ARCHIVED (irreversible)`;

/**
 * The entity types `applyStatusUpdate` maps a status for. Every other type
 * (advertiser, site, floodlight…) is refused before anything is read, so the
 * schema does not offer it (cm360 #11).
 */
const STATUS_ENTITY_TYPES = ["campaign", "ad", "creative", "placement"] as const;

export const BulkUpdateStatusInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z
      .enum(STATUS_ENTITY_TYPES)
      .describe("Type of entities to update (the four types with a status mapping)"),
    entityIds: z
      .array(cm360EntityIdSchema("Entity ID"))
      .min(1)
      .max(50)
      .describe("Entity IDs to update (max 50)"),
    status: z.string().min(1).describe("New status value (e.g., ARCHIVED, ACTIVE, PAUSED)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) without prompting for confirmation or calling the CM360 API. No statuses are changed."
      ),
  })
  .describe("Parameters for bulk status update");

export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    successCount: z.number().describe("Number of items that succeeded"),
    failureCount: z.number().describe("Number of items that failed"),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          entityId: z.string(),
        })
      )
      .describe("Per-entity results"),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any CM360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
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
  // The write outcome (#422): a failure before the first CM360 write request
  // (validation, capacity, a declined or unanswerable confirmation) is a
  // refusal with evidence; the batch's own outcome follows from its rows
  // (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateStatus(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateStatus(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<BulkUpdateStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The per-user rate-limit key comes from the session, so resolve it before
  // the capacity projection (dry-run and execute alike).
  const { cm360Service } = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(input, cm360Service.quotaUser);
    return {
      confirmed: true,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // A status the entity type has no mapping for would fail every item after
  // its GET; refuse it before prompting or sending anything.
  const statusError = unsupportedStatusError(input.entityType as CM360EntityType, input.status);
  if (statusError) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, statusError);
  }

  // Each entity is a GET + PUT on `cm360:user:{quotaUser}`. Refuse a batch that
  // cannot clear the rate limit within the queue budget before prompting the
  // user or sending anything — otherwise it queues for minutes, past client
  // and Cloud Run timeouts, while the writes keep landing.
  assertCM360BulkCapacity(TOOL_NAME, "status", cm360Service.quotaUser, input.entityIds.length);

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
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const entityType = input.entityType as CM360EntityType;
  // Every check that refuses is behind us: from here the rows may send writes.
  markDispatched();
  const bulkResults = await cm360Service.bulkUpdateStatus(
    entityType,
    input.profileId,
    input.entityIds,
    input.status,
    (current, status) => applyStatusUpdate(entityType, current, status),
    context
  );

  let updated = 0;
  let failed = 0;
  const results: BulkUpdateStatusOutput["results"] = bulkResults.map((r) => {
    if (r.success) {
      updated++;
      return { entityId: r.entityId, success: true, outcome: r.outcome };
    }
    failed++;
    return { entityId: r.entityId, success: false, outcome: r.outcome, error: r.error };
  });

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      succeeded: updated,
      failed,
      partial_success: updated > 0 && failed > 0,
      target_status: input.status,
    },
  };

  return {
    confirmed: true,
    successCount: updated,
    failureCount: failed,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must be non-empty) and projects the would-be effect (an N-entity
 * status change to one target status). CM360 has no native bulk validate, so
 * both axes are symbolic. Also projects the batch against the rate limiter
 * (read-only) so a batch the execute path would refuse as
 * `BULK_EXCEEDS_CAPACITY` fails here too. No I/O.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  quotaUser: string
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  input.entityIds.forEach((id, i) => {
    if (!id || id.trim().length === 0) {
      validationErrors.push({
        code: "INVALID_ENTITY_ID",
        message: `entityIds[${i}] must be a non-empty entity ID`,
        field: `entityIds.${i}`,
      });
    }
  });
  // Parity with the execute path's refusal of an unmapped status.
  const statusError = unsupportedStatusError(input.entityType as CM360EntityType, input.status);
  if (statusError) {
    validationErrors.push({ code: "UNSUPPORTED_STATUS", message: statusError, field: "status" });
  }
  // Parity with the execute path's assertCM360BulkCapacity refusal.
  const capacityError = cm360BulkCapacityDryRunError(
    TOOL_NAME,
    "status",
    quotaUser,
    input.entityIds.length,
    "entityIds"
  );
  if (capacityError) validationErrors.push(capacityError);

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

/**
 * The refusal {@link applyStatusUpdate} would raise for this entity type and
 * status, or undefined when the pair is mapped. The mapping does not depend on
 * the entity's current state, so it can be checked before anything is read.
 */
function unsupportedStatusError(
  entityType: CM360EntityType,
  requestedStatus: string
): string | undefined {
  try {
    applyStatusUpdate(entityType, {}, requestedStatus);
    return undefined;
  } catch (error) {
    if (error instanceof McpError) return error.message;
    throw error;
  }
}

function applyStatusUpdate(
  entityType: CM360EntityType,
  current: Record<string, unknown>,
  requestedStatus: string
): Record<string, unknown> {
  const normalizedStatus = requestedStatus.toUpperCase();

  switch (entityType) {
    case "campaign":
      if (normalizedStatus === "ACTIVE") return { ...current, archived: false };
      if (normalizedStatus === "ARCHIVED") return { ...current, archived: true };
      break;
    case "ad":
    case "creative":
      if (normalizedStatus === "ACTIVE") return { ...current, active: true, archived: false };
      if (normalizedStatus === "ARCHIVED") return { ...current, active: false, archived: true };
      break;
    case "placement":
      if (normalizedStatus === "ACTIVE")
        return { ...current, activeStatus: "PLACEMENT_STATUS_ACTIVE" };
      if (normalizedStatus === "INACTIVE" || normalizedStatus === "PAUSED") {
        return { ...current, activeStatus: "PLACEMENT_STATUS_INACTIVE" };
      }
      if (normalizedStatus === "ARCHIVED")
        return { ...current, activeStatus: "PLACEMENT_STATUS_ARCHIVED" };
      if (normalizedStatus === "PERMANENTLY_ARCHIVED") {
        return { ...current, activeStatus: "PLACEMENT_STATUS_PERMANENTLY_ARCHIVED" };
      }
      break;
    default:
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Status updates are not supported for entity type: ${entityType}`
      );
  }

  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `Unsupported status "${requestedStatus}" for entity type ${entityType}`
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
  const summary = `Bulk status update: ${result.successCount} succeeded, ${result.failureCount} failed`;
  const details = result.results
    .filter((r) => !r.success)
    .map((r) => `  - ${r.entityId}: ${r.error}`)
    .join("\n");
  const failureDetails = details ? `\n\nFailures:\n${details}` : "";

  return [
    {
      type: "text" as const,
      text: `${summary}${failureDetails}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "cm360.bulk_update_status.v1",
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
      label: "Archive multiple campaigns",
      input: {
        profileId: "123456",
        entityType: "campaign",
        entityIds: ["111", "222", "333"],
        status: "ARCHIVED",
      },
    },
    {
      label: "Set placements inactive",
      input: {
        profileId: "123456",
        entityType: "placement",
        entityIds: ["444", "555"],
        status: "INACTIVE",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
