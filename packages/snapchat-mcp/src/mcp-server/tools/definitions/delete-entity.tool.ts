// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertSnapchatBulkCapacity,
  snapchatBulkCost,
  snapchatBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import {
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  bulkRowOutcomeSchema,
} from "@cesteral/shared";
import {
  snapchatRowFailureOutcome,
  withSnapchatWriteOutcome,
} from "../../../services/snapchat/write-outcome.js";
import { getEntityTypeEnum, type SnapchatEntityType } from "../utils/entity-mapping.js";
import {
  elicitBulkDeleteConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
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

const TOOL_NAME = "snapchat_delete_entity";
const TOOL_TITLE = "Delete Snapchat Ads Entity";
const TOOL_DESCRIPTION = `Delete one or more Snapchat Ads entities.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Each ID is deleted with its own \`DELETE /v1/{entity}s/{id}\` request (after a read that
confirms the entity belongs to this session's ad account); per-ID results are reported.
Deleted entities cannot be recovered. To stop delivery reversibly, use
\`snapchat_bulk_update_status\` with \`PAUSED\` instead.`;

const EFFECT_KIND = "entities_deleted";

export const DeleteEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to delete"),
    adAccountId: z.string().min(1).describe("Snapchat Advertiser ID"),
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe("Array of entity IDs to delete (max 20)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk delete) without prompting for confirmation or calling the Snapchat API. No entities are deleted."
      ),
  })
  .describe("Parameters for deleting Snapchat Ads entities");

export const DeleteEntityOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    deleted: z.boolean().describe("True only when every requested id was deleted."),
    entityType: z.string(),
    entityIds: z.array(z.string()),
    successCount: z.number().describe("Number of ids Snapchat confirmed deleted"),
    failureCount: z.number().describe("Number of ids whose delete request failed"),
    results: z
      .array(
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's delete did: `applied` exactly when `success` is true (Snapchat answered request_status SUCCESS); a failed row is `refused` (the ownership read or a check failed before the DELETE was sent) or `unknown` (the DELETE may have been applied). Treat `unknown` as possibly deleted."
          ),
        })
      )
      .describe("Per-id delete outcome (Snapchat deletes entities one request each)"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entities were deleted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entities_deleted` + scalar batch audit summary with requested/succeeded/failed counts). Present on a confirmed execute. A bulk delete is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Snapchat write request stopped it (capacity, a declined confirmation, the account scope), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity delete result");

type DeleteEntityInput = z.infer<typeof DeleteEntityInputSchema>;
type DeleteEntityOutput = z.infer<typeof DeleteEntityOutputSchema>;

/**
 * The write outcome (#422, #444): a failure before any DELETE (capacity, a
 * declined confirmation, the account scope) is a refusal with evidence; each
 * row states its own outcome and the batch's follows from its rows
 * (`bulkWriteOutcome`); a dry run states none.
 */
export async function deleteEntityLogic(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteEntityOutput> {
  return withSnapchatWriteOutcome((markDispatched) =>
    runDeleteEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteEntity(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DeleteEntityOutput> {
  // Effect-class write: a bulk delete batch is governed as one batch effect, not
  // one canonical entity. Snapshot-level bulk governance is a future contract.
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The session decides which bucket the batch is projected against (its own
  // per-user key), so the dry run resolves it too: a dry run with no session
  // fails as the real call would.
  const session = resolveSessionServices(sdkContext);

  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(
      input,
      snapchatBulkCapacityDryRunErrors(
        TOOL_NAME,
        input.entityIds.length,
        snapchatBulkCost.delete(session.snapchatService, input.entityType),
        "entityIds"
      )
    );
    return {
      confirmed: true,
      deleted: false,
      entityType: input.entityType,
      entityIds: input.entityIds,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first read/delete.
  assertSnapchatBulkCapacity(
    TOOL_NAME,
    input.entityIds.length,
    snapchatBulkCost.delete(session.snapchatService, input.entityType)
  );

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
      deleted: false,
      entityType: input.entityType,
      entityIds: input.entityIds,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const { snapchatService, boundAdAccountId } = session;
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  // Snapchat deletes entities one request each (entity-specific DELETE paths).
  // Use allSettled so a failure after an earlier success is recorded honestly —
  // destructive work already happened and must be reflected, not thrown away.
  markDispatched();
  // Set per row just before its DELETE leaves (after the ownership read): a
  // failure of the read before it sent nothing, so that row is refused; from
  // the DELETE on it is classified.
  const deleteSent = input.entityIds.map(() => false);
  const settled = await Promise.allSettled(
    input.entityIds.map((entityId, i) =>
      snapchatService.deleteEntity(input.entityType as SnapchatEntityType, entityId, context, {
        onSend: () => {
          deleteSent[i] = true;
        },
      })
    )
  );
  const results = settled.map((outcome, i) => ({
    entityId: input.entityIds[i],
    success: outcome.status === "fulfilled",
    ...(outcome.status === "rejected"
      ? { error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) }
      : {}),
    outcome:
      outcome.status === "fulfilled"
        ? ("applied" as const)
        : snapchatRowFailureOutcome(outcome.reason, deleteSent[i]),
  }));
  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.length - successCount;

  // Batch effect carries the real per-id outcome counts.
  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityIds.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
    },
  };

  return {
    confirmed: true,
    deleted: failureCount === 0,
    entityType: input.entityType,
    entityIds: input.entityIds,
    successCount,
    failureCount,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `delete_entity`. Validates every id is non-empty
 * and projects the would-be effect (an N-item delete of one entity kind).
 * Snapchat has no native bulk validate, so both axes are symbolic. Pure.
 */
function buildBulkEffectDryRun(
  input: DeleteEntityInput,
  capacityErrors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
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
        text: `Bulk deletion of ${result.entityIds.length} ${result.entityType}(s) cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const lines: string[] = [
    `${result.entityType} deletions: ${result.successCount}/${result.entityIds.length} succeeded, ${result.failureCount} failed`,
    "",
  ];
  for (const r of result.results) {
    lines.push(r.success ? `  ${r.entityId}: deleted` : `  ${r.entityId}: FAILED - ${r.error}`);
  }
  lines.push("", `Timestamp: ${result.timestamp}`);
  return [{ type: "text" as const, text: lines.join("\n") }];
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
      platform: "snapchat",
      contractPlatformSlug: "snapchat",
      contractToolSlug: "delete_entity",
      operation: ["bulk_job"],
      // Effect-class: a bulk delete batch is governed as one batch effect (no
      // canonical per-entity snapshot).
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "snapchat.delete_entity.v1",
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
      label: "Delete a single campaign",
      input: {
        entityType: "campaign",
        adAccountId: "1234567890",
        entityIds: ["1800123456789"],
      },
    },
    {
      label: "Delete multiple ad groups",
      input: {
        entityType: "adGroup",
        adAccountId: "1234567890",
        entityIds: ["1700111111111", "1700222222222"],
      },
    },
  ],
  logic: deleteEntityLogic,
  responseFormatter: deleteEntityResponseFormatter,
  // Unlike meta, dryRun here never reads the entity (symbolic id check) and there is no before/after.
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
