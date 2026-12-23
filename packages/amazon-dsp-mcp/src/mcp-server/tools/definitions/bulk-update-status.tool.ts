// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { WRITE_OUTCOME_VERSION, bulkWriteOutcome, refusedBeforeDispatch } from "@cesteral/shared";
import { withAmazonDspFailureOutcome } from "../../../services/amazon-dsp/write-outcome.js";
import { BulkWriteOutcomeField, RowOutcomeField } from "../utils/write-outcome-fields.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAmazonDspBulkCapacity,
  bulkCapacityDryRunError,
  withBulkCapacityError,
  ONE_WRITE_PER_ITEM,
} from "../utils/bulk-capacity.js";
import { assertAccountScope } from "@cesteral/shared";
import { getUpdatableEntityTypeEnum, type AmazonDspEntityType } from "../utils/entity-mapping.js";
import { AccountIdSchema } from "../utils/account-id.js";
import {
  amazonDspAcceptedValues,
  amazonDspEntityReader,
  skipReadReason,
} from "../utils/preview-read.js";
import {
  BulkProjectedRowSchema,
  buildReadChangedValues,
  formatProjectedRows,
  formatRowChanges,
  projectBulkRows,
  rowChangedValuesShape,
  elicitBulkStatusChangeConfirmation,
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

const TOOL_NAME = "amazon_dsp_bulk_update_status";
const TOOL_TITLE = "AmazonDsp Bulk Status Update";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update the status of Amazon DSP entities via the Amazon Ads Unified API (\`POST /adsApi/v1/update/{resource}\` with \`{ <id>, state }\`, one entity per request).

**Supported entity types:** ${getUpdatableEntityTypeEnum().join(", ")}

**Status values** (the Unified \`DSPUpdateState\` enum):
- **ENABLED** — Activate/resume entities
- **PAUSED** — Pause entities

ARCHIVED is not an update state on the Unified API, and Amazon has no way to delete or archive an order, line item or creative: pause it. \`amazon_dsp_delete_entity\` removes targets and creative associations only.

Each applied row lists the state it wrote under \`changed\`. Preview change reads the entities (one query)
and lists each one's current and new state under \`projectedRows\`.`;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(getUpdatableEntityTypeEnum()).describe("Type of entities to update"),
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    accountId: AccountIdSchema,
    entityIds: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe("Array of entity IDs to update (max 20)"),
    operationStatus: z
      .enum(["ENABLED", "PAUSED"])
      .describe("Target state to apply (ENABLED=active, PAUSED=paused)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (one query, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation. No statuses are changed."
      ),
  })
  .describe("Parameters for bulk status update of AmazonDsp Ads entities");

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
          outcome: RowOutcomeField,
        })
      )
      .describe(
        "Per-entity outcome, in request order. An applied row lists `state` under `changed` with its new value (no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, `state` with its current and new value (`changed`; `[]` when it already has the target state), or `error` when it could not be read."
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
    writeOutcome: BulkWriteOutcomeField,
  })
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * The write outcome (#444): a failure or decline before the Amazon requests
 * (validation, capacity, the confirmation prompt, a mismatched account) is a
 * refusal with evidence; the batch's own outcome follows from its rows
 * (`bulkWriteOutcome`); a failure from `markDispatched` on is `unknown`. A dry
 * run states none.
 */
export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  return withAmazonDspFailureOutcome((markDispatched) =>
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

  const entityType = input.entityType as AmazonDspEntityType;

  // Symbolic dry-run: validate the batch, read the entities and project the
  // would-be effect. No confirmation prompt, no write.
  if (input.dry_run === true) {
    const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
    assertAccountScope(input.profileId, boundProfileId, "profileId");
    const capacityError = bulkCapacityDryRunError(
      TOOL_NAME,
      input.entityIds.length,
      ONE_WRITE_PER_ITEM,
      "entityIds"
    );
    const read = amazonDspEntityReader(
      amazonDspService,
      entityType,
      input.accountId,
      input.entityIds,
      context
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityIds.map((id, i) => ({
        entityId: id,
        invalid: entityIdErrors(id, i)[0]?.message,
        errorField: `entityIds.${i}`,
        read: async () =>
          buildReadChangedValues(await read(id), { state: input.operationStatus }, ["state"]),
      })),
      skipReadReason(capacityError)
    );
    const dryRun = withBulkCapacityError(buildBulkEffectDryRun(input, readErrors), capacityError);
    return {
      confirmed: true,
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      projectedRows,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first write. One 3-token amazon_dsp:write per item.
  assertAmazonDspBulkCapacity(TOOL_NAME, input.entityIds.length, ONE_WRITE_PER_ITEM);

  const confirmed = await elicitBulkStatusChangeConfirmation({
    count: input.entityIds.length,
    entityLabel: input.entityType,
    targetStatus: input.operationStatus,
    // Every status the schema offers can be set back: none is terminal here.
    irreversible: false,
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

  const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.profileId, boundProfileId, "profileId");

  // The rows run from here; a failure of a row's own checks is that row's.
  markDispatched();
  const result = await amazonDspService.bulkUpdateStatus(
    entityType,
    input.accountId,
    input.entityIds,
    input.operationStatus as string,
    context
  );
  // An applied row reports the state it wrote (#514).
  const results = result.results.map(({ entity, ...row }) =>
    row.success
      ? {
          ...row,
          ...amazonDspAcceptedValues(entity, {
            item: { state: input.operationStatus },
            fields: ["state"],
          }),
        }
      : row
  );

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
 * status change to one target status). Amazon DSP has no native bulk validate,
 * so both axes are symbolic. Pure (no I/O): `readErrors` carries what the reads found.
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
    // ENABLED / PAUSED only since #234 (no ARCHIVED on the Unified update) —
    // every value this tool accepts is reversible by the other.
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "amazon_dsp",
      contractPlatformSlug: "amazon_dsp",
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "amazon_dsp.bulk_update_status.v1",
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
      label: "Pause multiple orders (campaigns)",
      input: {
        entityType: "order",
        profileId: "1234567890",
        accountId: "5550001112223",
        entityIds: ["581234567890123", "581234567890124"],
        operationStatus: "PAUSED",
      },
    },
    {
      label: "Enable a line item (ad group) after setup",
      input: {
        entityType: "lineItem",
        profileId: "1234567890",
        accountId: "5550001112223",
        entityIds: ["592345678901234"],
        operationStatus: "ENABLED",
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
