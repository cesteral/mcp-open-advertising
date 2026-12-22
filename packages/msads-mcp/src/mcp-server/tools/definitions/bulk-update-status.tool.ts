// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { assertMsAdsAccountScope } from "../utils/account-scope.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMsAdsBulkCapacity,
  bulkCapacityDryRunError,
  withBulkCapacityError,
  oneStatusWritePerItem,
} from "../utils/bulk-capacity.js";
import { getEntityConfig, type MsAdsEntityType } from "../utils/entity-mapping.js";
import { parentIdInputFields, resolveParentId, validateParentId } from "../utils/parent-ids.js";
import {
  McpError,
  JsonRpcErrorCode,
  elicitBulkStatusChangeConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildWrittenValues,
  projectBulkRows,
  formatProjectedRows,
  formatRowChanges,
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
import { chunkedEntityReader, previewUnavailable } from "../utils/preview-read.js";
import { buildReadChanges } from "../../../services/msads/read-changes.js";

const TOOL_NAME = "msads_bulk_update_status";
const TOOL_TITLE = "Bulk Update Microsoft Ads Entity Status";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the status of multiple Microsoft Advertising entities.

Valid statuses: Active, Paused. Microsoft Advertising's \`Deleted\` status is "for internal use
only" on every one of these entity types; delete an entity with msads_delete_entity.

Supported entity types are the ones with a settable Status: campaign, adGroup, ad,
keyword. All IDs in one call belong to one parent, sent as the request-body parent
element Microsoft Ads' Update operation requires: campaign needs \`accountId\`,
adGroup needs \`campaignId\`, ad and keyword need \`adGroupId\`.

Each applied row lists the status it sent (\`changed\`). Preview change reads the entities and lists
each change with its previous value under \`projectedRows\`.`;

/**
 * Entity types with a writable Status in v13 (`campaign.md`, `adgroup.md`,
 * `ad.md`, `keyword.md`). Budget, Label and Audience have no Status element,
 * and AdExtension Status is always Active.
 */
const STATUS_ENTITY_TYPES = ["campaign", "adGroup", "ad", "keyword"] as const;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(STATUS_ENTITY_TYPES).describe("Type of entities to update"),
    entityIds: z.array(z.string()).min(1).describe("Array of entity IDs"),
    status: z
      .enum(["Active", "Paused"])
      .describe(
        "New status. Active or Paused: the values campaign, ad group, ad and keyword Update accepts"
      ),
    ...parentIdInputFields,
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation. No statuses are changed."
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
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` when Microsoft Ads' answer confirms it, `refused` when nothing was sent for it, otherwise `unknown` (an item listed in PartialErrors, a 2xx that does not confirm it)."
          ),
        })
      )
      .describe(
        "Per-entity results. An applied row lists `Status` under `changed` (`new` as sent; no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, the status change (`[]` when it already has the target value), or `error` when its id is invalid or it could not be read."
      ),
    entityType: z.string(),
    successCount: z.number(),
    failureCount: z.number(),
    status: z.string(),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk status update result with per-entity outcomes");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  // The write outcome (#422, #444): see bulkCreateEntitiesLogic.
  guardBeforeWrite(input.dry_run, () => assertMsAdsAccountScope(sdkContext, input.accountId));
  // Effect-class write: a bulk batch of N status changes is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The per-user / per-customer rate-limit buckets come from the session, so
  // resolve it before the capacity projection (dry-run and execute alike).
  const { msadsService } = guardBeforeWrite(input.dry_run, () =>
    resolveSessionServices(sdkContext)
  );

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const capacityError = bulkCapacityDryRunError(
      TOOL_NAME,
      input.entityIds.length,
      oneStatusWritePerItem(msadsService.quotaScope),
      "entityIds"
    );
    const entityType = input.entityType as MsAdsEntityType;
    const parentId = resolveParentId(input);
    const parentField = getEntityConfig(entityType).writeParentIdField;
    const params = parentField && parentId ? { [parentField]: Number(parentId) } : {};
    const skipReason = capacityError
      ? "not read: the batch exceeds the rate limiter's capacity"
      : validateParentId(input).length > 0
        ? "not read: the parent ID is missing"
        : previewUnavailable(entityType, params);
    const read = chunkedEntityReader(msadsService, entityType, input.entityIds, params, context);
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((entityId, i) => ({
        entityId,
        invalid: entityId.trim() ? undefined : `entityIds[${i}] must be a non-empty entity ID`,
        errorField: `entityIds.${i}`,
        read: async () =>
          buildReadChanges(await read(entityId), { Status: input.status }, ["Status"]),
      })),
      skipReason
    );
    const dryRun = withBulkCapacityError(buildBulkEffectDryRun(input, readErrors), capacityError);
    return {
      confirmed: true,
      results: [],
      entityType: input.entityType,
      successCount: 0,
      failureCount: 0,
      status: input.status,
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  return withMsAdsWriteOutcome(async (markDispatched) => {
    // Refuse before prompting when the request-body parent ID is missing — the
    // Update call cannot succeed without it.
    const parentErrors = validateParentId(input);
    if (parentErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid bulk status update: ${parentErrors.map((e) => e.message).join("; ")}`
      );
    }

    // Refuse a batch the rate limiter cannot admit in time — before the prompt
    // and before the first Update. One 1-token write per entity, on both quota buckets.
    assertMsAdsBulkCapacity(
      TOOL_NAME,
      input.entityIds.length,
      oneStatusWritePerItem(msadsService.quotaScope)
    );

    const confirmed = await elicitBulkStatusChangeConfirmation({
      count: input.entityIds.length,
      entityLabel: input.entityType,
      targetStatus: input.status,
      // Every status the schema offers can be set back: none is terminal here.
      irreversible: false,
      impactPreview: input.entityIds,
      sdkContext,
    });
    if (!confirmed) {
      return {
        confirmed: false,
        declineReason: "user_declined",
        results: [],
        entityType: input.entityType,
        successCount: 0,
        failureCount: 0,
        status: input.status,
        timestamp: new Date().toISOString(),
        dispatchedCapability,
        writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
      };
    }

    markDispatched();
    const { results } = await msadsService.bulkUpdateStatus(
      input.entityType as MsAdsEntityType,
      input.entityIds,
      input.status,
      context,
      resolveParentId(input)
    );

    const successCount = results.filter((r) => r.success).length;
    const failureCount = results.length - successCount;

    const effect: EffectResult = {
      effectKind: EFFECT_KIND,
      summary: {
        entity_kind: input.entityType,
        requested: input.entityIds.length,
        succeeded: successCount,
        failed: failureCount,
        partial_success: successCount > 0 && failureCount > 0,
        target_status: input.status,
      },
    };

    return {
      confirmed: true,
      // A row reports the status it sent (#514).
      results: results.map((r) => ({
        ...r,
        ...(r.success && r.outcome === "applied"
          ? buildWrittenValues({ Status: input.status }, ["Status"])
          : {}),
      })),
      entityType: input.entityType,
      successCount,
      failureCount,
      status: input.status,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(results),
    };
  });
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity ID must be non-empty) and projects the would-be effect (an N-entity
 * status change to one target status). Microsoft Ads has no native bulk
 * validate, so both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...validateParentId(input), ...readErrors];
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
          `Dry run: bulk status change of ${String(n)} ${result.entityType}(s) to ${String(status)} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No statuses were changed.` +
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
        text: `Bulk status update of ${result.entityType} entities cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const summary = `Bulk status update: ${result.successCount} succeeded, ${result.failureCount} failed (target status: ${result.status})`;

  const details = result.results
    .map(
      (r) =>
        `  ${r.entityId}: ${r.success ? `OK ${formatRowChanges(r)}`.trimEnd() : `FAILED — ${r.error}`}`
    )
    .join("\n");

  return [
    {
      type: "text" as const,
      text: `${summary}\n\nEntity type: ${result.entityType}\n\nResults:\n${details}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.bulk_update_status.v1",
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
        accountId: "789012",
        entityIds: ["123", "456"],
        status: "Paused",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  // results[].error is Microsoft's per-item failure text and is printed in block 0. dryRun is symbolic over caller ids.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
