// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { WRITE_OUTCOME_VERSION, bulkWriteOutcome, refusedBeforeDispatch } from "@cesteral/shared";
import type { BulkRowOutcome } from "@cesteral/shared";
import {
  outcomeOfRowError,
  runOutcomeRow,
  withAmazonDspFailureOutcome,
} from "../../../services/amazon-dsp/write-outcome.js";
import { BulkWriteOutcomeField, RowOutcomeField } from "../utils/write-outcome-fields.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAmazonDspBulkCapacity,
  bulkCapacityDryRunError,
  withBulkCapacityError,
  ONE_WRITE_PER_ITEM,
} from "../utils/bulk-capacity.js";
import { assertAccountScope } from "@cesteral/shared";
import { getDeletableEntityTypeEnum, type AmazonDspEntityType } from "../utils/entity-mapping.js";
import { AccountIdSchema } from "../utils/account-id.js";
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

const TOOL_NAME = "amazon_dsp_delete_entity";
const TOOL_TITLE = "Delete AmazonDsp Ads Entity";
const TOOL_DESCRIPTION = `Remove one or more Amazon DSP entities. Irreversible.

**Supported entity types:** ${getDeletableEntityTypeEnum().join(", ")}

- **target**, **creativeAssociation**: deleted via the Amazon Ads Unified API (\`POST /adsApi/v1/delete/targets\` / \`delete/adAssociations\`).
- **order**, **lineItem**: the Unified API has no delete and no ARCHIVED update state for campaigns / ad groups, so these are archived through the LEGACY \`PUT /dsp/orders|lineItems/{id} { state: "ARCHIVED" }\` call (never verified live).
- **creative** (ad) cannot be removed here — delete its creativeAssociation, or pause it.

Consider \`amazon_dsp_bulk_update_status\` with PAUSED first.`;

const EFFECT_KIND = "entities_deleted";

export const DeleteEntityInputSchema = z
  .object({
    entityType: z.enum(getDeletableEntityTypeEnum()).describe("Type of entity to delete"),
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    accountId: AccountIdSchema,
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
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk removal) without prompting for confirmation or calling the Amazon DSP API. Nothing is removed."
      ),
  })
  .describe("Parameters for deleting AmazonDsp Ads entities");

export const DeleteEntityOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    entityType: z.string(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(
      z.object({
        entityId: z.string(),
        success: z.boolean(),
        mode: z
          .enum(["unified_delete", "legacy_archive"])
          .optional()
          .describe(
            "How the entity was removed: Unified delete (targets, ad associations) or the legacy archive PUT (orders, line items)"
          ),
        error: z.string().optional(),
        outcome: RowOutcomeField,
      })
    ),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was removed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entities_deleted` + scalar batch audit summary). Present on a confirmed execute. A bulk delete is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class; the governed result is the batch effect, not one entity). Present on every response."
    ),
    writeOutcome: BulkWriteOutcomeField,
  })
  .describe("Entity delete result");

type DeleteEntityInput = z.infer<typeof DeleteEntityInputSchema>;
type DeleteEntityOutput = z.infer<typeof DeleteEntityOutputSchema>;

/**
 * Whether a legacy archive `PUT` answer confirms the archive: an object that
 * states `state: "ARCHIVED"`. The legacy call is unverified live and Amazon's
 * answer shape for it is not cited anywhere in the repo, so a 2xx that does not
 * echo the state it was asked for is not taken as confirmation.
 */
function legacyArchiveConfirmed(entity: unknown): boolean {
  return (
    typeof entity === "object" &&
    entity !== null &&
    (entity as Record<string, unknown>).state === "ARCHIVED"
  );
}

/**
 * The write outcome (#444): a failure or decline before the Amazon requests
 * (capacity, the confirmation prompt, a mismatched account, an entity type that
 * cannot be removed) is a refusal with evidence; the batch's own outcome follows
 * from its rows (`bulkWriteOutcome`); a failure from `markDispatched` on is
 * `unknown`. A dry run states none.
 */
export async function deleteEntityLogic(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteEntityOutput> {
  return withAmazonDspFailureOutcome((markDispatched) =>
    runDeleteEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteEntity(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<DeleteEntityOutput> {
  // Effect-class write: a bulk batch of N deletions is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = withBulkCapacityError(
      buildBulkEffectDryRun(input),
      bulkCapacityDryRunError(TOOL_NAME, input.entityIds.length, ONE_WRITE_PER_ITEM, "entityIds")
    );
    return {
      confirmed: true,
      entityType: input.entityType,
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first write. One 3-token amazon_dsp:write per item.
  assertAmazonDspBulkCapacity(TOOL_NAME, input.entityIds.length, ONE_WRITE_PER_ITEM);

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
      entityType: input.entityType,
      totalRequested: input.entityIds.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The deletion was declined at the confirmation prompt"),
    };
  }

  const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.profileId, boundProfileId, "profileId");

  const results: Array<{
    entityId: string;
    success: boolean;
    outcome: BulkRowOutcome;
    mode?: "unified_delete" | "legacy_archive";
    error?: string;
  }> = [];

  // The rows run from here; a failure of a row's own checks is that row's.
  markDispatched();
  for (const entityId of input.entityIds) {
    try {
      const { mode, entity } = await runOutcomeRow((markRowDispatched) =>
        amazonDspService.deleteEntity(
          input.entityType as AmazonDspEntityType,
          input.accountId,
          entityId,
          context,
          { onDispatch: markRowDispatched }
        )
      );
      if (mode === "legacy_archive" && !legacyArchiveConfirmed(entity)) {
        results.push({
          entityId,
          success: false,
          outcome: "unknown",
          mode,
          error:
            "Amazon answered 2xx to the legacy archive request without confirming state ARCHIVED, so the archive is not confirmed",
        });
        continue;
      }
      results.push({ entityId, success: true, outcome: "applied", mode });
    } catch (error) {
      results.push({
        entityId,
        success: false,
        outcome: outcomeOfRowError(error),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const successCount = results.filter((r) => r.success).length;
  const failureCount = input.entityIds.length - successCount;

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
    entityType: input.entityType,
    totalRequested: input.entityIds.length,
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
 * Symbolic effect dry-run for `delete_entity`. Validates the batch (every id must
 * be a non-empty entity id) and projects the would-be effect (an N-item removal
 * of one entity kind). The Unified delete operations declare no validate-only
 * mode, so both axes are symbolic. Pure (no I/O).
 */
function buildBulkEffectDryRun(input: DeleteEntityInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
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
          `Dry run: removing ${String(n)} ${String(kind)}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was removed.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Removal of ${result.totalRequested} ${result.entityType}(s) cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const lines: string[] = [
    `${result.entityType} deletions: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`,
    "",
  ];

  for (const r of result.results) {
    if (r.success) {
      lines.push(
        `  ${r.entityId}: ${r.mode === "legacy_archive" ? "archived (legacy /dsp PUT)" : "deleted"}`
      );
    } else {
      lines.push(`  ${r.entityId}: FAILED - ${r.error}`);
    }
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
      platform: "amazon_dsp",
      contractPlatformSlug: "amazon_dsp",
      contractToolSlug: "delete_entity",
      operation: ["bulk_job"],
      // Effect-class: a bulk delete batch is governed as one batch effect (no
      // canonical per-entity snapshot). Snapshot-level bulk governance is a future
      // bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "amazon_dsp.delete_entity.v1",
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Delete targets from an ad group",
      input: {
        entityType: "target",
        profileId: "1234567890",
        accountId: "5550001112223",
        entityIds: ["603456789012345", "603456789012346"],
      },
    },
    {
      label: "Archive an order (campaign) — legacy call",
      input: {
        entityType: "order",
        profileId: "1234567890",
        accountId: "5550001112223",
        entityIds: ["581234567890123"],
      },
    },
  ],
  logic: deleteEntityLogic,
  responseFormatter: deleteEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
