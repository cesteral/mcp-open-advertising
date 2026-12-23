// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { WRITE_OUTCOME_VERSION, bulkWriteOutcome, refusedBeforeDispatch } from "@cesteral/shared";
import { withAmazonDspFailureOutcome } from "../../../services/amazon-dsp/write-outcome.js";
import { BulkWriteOutcomeField, RowOutcomeField } from "../utils/write-outcome-fields.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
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
import { symbolicValidateUpdate } from "../utils/dry-run.js";
import {
  amazonDspAcceptedValues,
  amazonDspEntityReader,
  amazonDspWrittenItem,
  skipReadReason,
} from "../utils/preview-read.js";
import {
  BulkProjectedRowSchema,
  buildReadChangedValues,
  formatProjectedRows,
  formatRowChanges,
  projectBulkRows,
  rowChangedValuesShape,
  BulkOperationResultSchema,
  elicitBulkMutationConfirmation,
  hasSensitiveBulkField,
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

const TOOL_NAME = "amazon_dsp_bulk_update_entities";
const TOOL_TITLE = "AmazonDsp Bulk Update Entities";
const TOOL_DESCRIPTION = `Batch update multiple Amazon DSP entities of the same type via the Amazon Ads Unified API (\`POST /adsApi/v1/update/{resource}\`, one item per request).

**Supported entity types:** ${getUpdatableEntityTypeEnum().join(", ")}

Each item must include an \`entityId\` and a \`data\` object with the fields to update
(Unified field names; \`state\` is ENABLED or PAUSED only). Updates are applied
concurrently (max concurrency 5).

Each applied row lists the fields it wrote under \`changed\`. Preview change reads the entities (one
query) and lists each item's changes with previous values under \`projectedRows\`.

Max 50 items per call.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getUpdatableEntityTypeEnum()).describe("Type of entities to update"),
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    accountId: AccountIdSchema,
    items: z
      .array(
        z.object({
          entityId: z.string().min(1).describe("Entity ID to update"),
          data: z.record(z.string(), z.any()).describe("Fields to update"),
        })
      )
      .min(1)
      .max(50)
      .describe("Array of update operations (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (one query, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation. No entities are updated."
      ),
  })
  .describe("Parameters for bulk entity updates");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z
      .array(
        BulkOperationResultSchema.omit({ entity: true }).extend({
          entityId: z.string(),
          ...rowChangedValuesShape,
          outcome: RowOutcomeField,
        })
      )
      .describe(
        "Per-item outcome, in request order. An applied row lists each field it wrote under `changed`, in Amazon's field names (no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the sent fields that would change (`changed`, in Amazon's field names; previous from a read and left out when the read does not return the field, new from the item), or `error` when the item is invalid or could not be read. An object or list is compared whole, so its previous value also shows parts Amazon adds, such as a bid's currency."
      ),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entities were updated."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entities_updated` + scalar batch audit summary). Present on a confirmed execute. A bulk write is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class; the governed result is the batch effect, not one entity). Present on every response."
    ),
    writeOutcome: BulkWriteOutcomeField,
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;
type BulkUpdateItem = BulkUpdateEntitiesInput["items"][number];

/**
 * The write outcome (#444): a failure or decline before the Amazon requests
 * (validation, capacity, the confirmation prompt, a mismatched account) is a
 * refusal with evidence; the batch's own outcome follows from its rows
 * (`bulkWriteOutcome`); a failure from `markDispatched` on is `unknown`. A dry
 * run states none.
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  return withAmazonDspFailureOutcome((markDispatched) =>
    runBulkUpdateEntities(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateEntities(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<BulkUpdateEntitiesOutput> {
  // Effect-class write: a bulk batch of N mutations is governed as a single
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
      input.items.length,
      ONE_WRITE_PER_ITEM,
      "items"
    );
    const itemErrors = input.items.map((item, i) => updateItemErrors(input, item, i));
    const read = amazonDspEntityReader(
      amazonDspService,
      entityType,
      input.accountId,
      input.items.filter((_, i) => itemErrors[i]!.length === 0).map((item) => item.entityId),
      context
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.items.map((item, i) => ({
        entityId: item.entityId,
        invalid: itemErrors[i]!.map((e) => e.message).join("; ") || undefined,
        errorField: `items.${i}.entityId`,
        read: async () => {
          const written = amazonDspWrittenItem(
            entityType,
            item.entityId,
            item.data,
            input.accountId
          );
          return buildReadChangedValues(await read(item.entityId), written.item, written.fields);
        },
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

  // Refuse a batch the dry-run would report as failing (e.g. state ARCHIVED,
  // an unmappable legacy field) before the prompt and the first write.
  const preflight = buildBulkEffectDryRun(input);
  if (!preflight.wouldSucceed) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid bulk update payload: ${preflight.validationErrors.map((e) => e.message).join("; ")}`
    );
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first write. One 3-token amazon_dsp:write per item.
  assertAmazonDspBulkCapacity(TOOL_NAME, input.items.length, ONE_WRITE_PER_ITEM);

  const payloads = input.items.map((it) => it.data ?? {});
  const confirmed = await elicitBulkMutationConfirmation({
    count: input.items.length,
    entityLabel: input.entityType,
    summary: "Applying field updates across multiple Amazon DSP entities.",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityId),
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      totalRequested: input.items.length,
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
  const bulkResult = await amazonDspService.bulkUpdateEntities(
    entityType,
    input.accountId,
    input.items,
    context
  );

  // An applied row reports the fields it wrote (#514).
  const results = bulkResult.results.map(({ entity, ...row }, i) => {
    const item = input.items[i]!;
    return row.success
      ? {
          ...row,
          ...amazonDspAcceptedValues(
            entity,
            amazonDspWrittenItem(entityType, item.entityId, item.data, input.accountId)
          ),
        }
      : row;
  });
  const totalSucceeded = results.filter((r) => r.success).length;
  const failureCount = input.items.length - totalSucceeded;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.items.length,
      succeeded: totalSucceeded,
      failed: failureCount,
      partial_success: totalSucceeded > 0 && failureCount > 0,
    },
  };

  return {
    confirmed: true,
    totalRequested: input.items.length,
    successCount: totalSucceeded,
    failureCount,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/** What is wrong with one item before anything is sent; such an item is not read. */
function updateItemErrors(
  input: BulkUpdateEntitiesInput,
  item: BulkUpdateItem,
  i: number
): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];
  if (!item.entityId || item.entityId.trim().length === 0) {
    errors.push({
      code: "INVALID_ENTITY_ID",
      message: `items[${i}].entityId must be a non-empty entity ID`,
      field: `items.${i}.entityId`,
    });
  }
  if (!item.data || typeof item.data !== "object" || Object.keys(item.data).length === 0) {
    errors.push({
      code: "EMPTY_UPDATE",
      message: `items[${i}].data must contain at least one field to update`,
      field: `items.${i}.data`,
    });
    return errors;
  }
  for (const e of symbolicValidateUpdate(
    input.entityType,
    item.entityId,
    item.data,
    input.accountId
  )) {
    errors.push({
      ...e,
      message: `items[${i}]: ${e.message}`,
      field: `items.${i}.${e.field ?? "data"}`,
    });
  }
  return errors;
}

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates the batch (every
 * item must target a non-empty entityId, carry a non-empty data payload and pass
 * the same Unified update translation execute runs) and projects the would-be
 * effect (an N-item update of one entity kind). The Unified update operations
 * declare no validate-only mode, so both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  readErrors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...input.items.flatMap((item, i) => updateItemErrors(input, item, i)),
    ...readErrors,
  ];

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType, requested: input.items.length },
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

export function bulkUpdateEntitiesResponseFormatter(
  result: BulkUpdateEntitiesOutput
): McpTextContent[] {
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
          `Dry run: bulk-updating ${String(n)} ${String(kind)}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were updated.` +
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
        text: `Bulk update of ${result.totalRequested} entities cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const lines: string[] = [
    `Bulk update: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`,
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

export const bulkUpdateEntitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkUpdateEntitiesInputSchema,
  outputSchema: BulkUpdateEntitiesOutputSchema,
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
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "amazon_dsp.bulk_update_entities.v1",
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
      label: "Bulk rename orders (campaigns)",
      input: {
        entityType: "order",
        profileId: "1234567890",
        accountId: "5550001112223",
        items: [
          { entityId: "581234567890123", data: { name: "Q3 Retargeting" } },
          { entityId: "581234567890124", data: { name: "Q3 Prospecting" } },
        ],
      },
    },
  ],
  logic: bulkUpdateEntitiesLogic,
  responseFormatter: bulkUpdateEntitiesResponseFormatter,
  // A failed read's platform error text is in $.projectedRows and $.dryRun.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.dryRun", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
