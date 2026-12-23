// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { adUpdateShapeErrors } from "../../../services/tiktok/tiktok-service.js";
import {
  assertTikTokBulkCapacity,
  tiktokBulkBuckets,
  tiktokBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  getEntityConfig,
  getEntityTypeEnum,
  type TikTokEntityType,
} from "../utils/entity-mapping.js";
import {
  BulkOperationResultWithOutcomeSchema,
  BulkProjectedRowSchema,
  batchedEntityReader,
  buildAcceptedValues,
  buildReadChangedValues,
  formatProjectedRows,
  formatRowChanges,
  payloadTopLevelFields,
  projectBulkRows,
  rowChangedValuesShape,
  elicitBulkMutationConfirmation,
  hasSensitiveBulkField,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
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

const TOOL_NAME = "tiktok_bulk_update_entities";
const TOOL_TITLE = "TikTok Bulk Update Entities";
const TOOL_DESCRIPTION = `Batch update multiple TikTok Ads entities of the same type.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Each item must include an \`entityId\` and a \`data\` object with fields to update.
Updates are applied concurrently (max concurrency 5). advertiser_id is automatically injected.

Max 50 items per call.

Each applied row lists the fields it wrote (\`changed\`: field and new value). Preview change reads the
entities and lists the changes with previous values under \`projectedRows\`.`;

const EFFECT_KIND = "entities_updated";
const MAX_ITEMS = 50;

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    advertiserId: z
      .string()
      .min(1)
      .describe(
        "TikTok Advertiser ID (informational — the session-bound advertiser from authentication is used for API calls)"
      ),
    items: z
      .array(
        z.object({
          entityId: z.string().min(1).describe("Entity ID to update"),
          data: z.record(z.string(), z.any()).describe("Fields to update"),
        })
      )
      .min(1)
      .max(MAX_ITEMS)
      .describe("Array of update operations (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (one GET, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation. No entities are updated."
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
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          entityId: z.string(),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-item outcome, in request order. An applied row lists each field it wrote under `changed` (`new` from TikTok's answer, or as sent where the answer leaves it out; no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the sent fields that would change (`changed`, previous from a read and left out when the read does not return the field, new from the item), or `error` when the item is invalid or could not be read."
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
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TikTok request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

type BulkUpdateItem = BulkUpdateEntitiesInput["items"][number];

/** Ids in one item's payload that name another target than the call does. */
function itemConflicts(input: BulkUpdateEntitiesInput, item: BulkUpdateItem, i: number) {
  const { idField } = getEntityConfig(input.entityType as TikTokEntityType);
  return payloadTargetConflicts(
    item.data,
    [
      { argument: `items.${i}.entityId`, value: item.entityId, fields: [idField] },
      { argument: "advertiserId", value: input.advertiserId, fields: ["advertiser_id"] },
    ],
    `items.${i}.data`
  );
}

function targetConflicts(input: BulkUpdateEntitiesInput) {
  return input.items.flatMap((item, i) => itemConflicts(input, item, i));
}

/**
 * The fields an item changes: each top-level field it sends, whole (TikTok
 * replaces a sent list or object), without the ids that only route the update
 * (an ad update carries its `adgroup_id`) and its request control `patch_update`.
 */
function writtenFields(entityType: TikTokEntityType, data: unknown): string[] {
  const { idField } = getEntityConfig(entityType);
  return payloadTopLevelFields(data, [idField, "advertiser_id", "adgroup_id", "patch_update"]);
}

/** What is structurally wrong with one item; such an item is not read. */
function itemErrors(entityType: string, item: BulkUpdateItem, i: number): DryRunValidationError[] {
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
  // The write refuses the same shapes, row by row (`TikTokService.updateEntity`).
  if (entityType === "ad") {
    for (const e of adUpdateShapeErrors(item.entityId, item.data)) {
      errors.push({
        ...e,
        message: `items[${i}]: ${e.message}`,
        field: `items.${i}.${e.field ?? "data"}`,
      });
    }
  }
  return errors;
}

/**
 * The write outcome (#422): a failure before the TikTok requests (validation,
 * capacity, a declined or unanswerable confirmation) is a refusal with evidence;
 * the batch's own outcome follows from its rows (`bulkWriteOutcome`); a dry run
 * states none.
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(tiktokWriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateEntities(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateEntities(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BulkUpdateEntitiesOutput> {
  // Effect-class write: a bulk batch of N mutations is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The session decides which bucket the batch is projected against (its own
  // per-token key), so the dry run resolves it too: a dry run with no session
  // fails as the real call would.
  const session = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    assertAccountScope(input.advertiserId, session.boundAdvertiserId, "advertiserId");
    const entityType = input.entityType as TikTokEntityType;
    const capacityErrors = tiktokBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.items.length,
      tiktokBulkBuckets.bulkUpdate(session.tiktokService, input.entityType, input.items),
      "items"
    );
    const invalid = input.items.map((item, i) =>
      [...itemErrors(input.entityType, item, i), ...itemConflicts(input, item, i)]
        .map((e) => e.message)
        .join("; ")
    );
    const read = batchedEntityReader({
      ids: input.items.filter((_, i) => !invalid[i]).map((item) => item.entityId),
      size: MAX_ITEMS,
      readChunk: (ids) => session.tiktokService.getEntitiesByIds(entityType, ids, context),
      label: getEntityConfig(entityType).displayName,
    });
    const { projectedRows, readErrors } = await projectBulkRows(
      input.items.map((item, i) => ({
        entityId: item.entityId,
        invalid: invalid[i] || undefined,
        errorField: `items.${i}.entityId`,
        read: async () =>
          buildReadChangedValues(
            await read(item.entityId),
            item.data,
            writtenFields(entityType, item.data)
          ),
      })),
      capacityErrors.length > 0
        ? "not read: the batch exceeds the rate limiter's capacity"
        : undefined
    );
    const dryRun = buildBulkEffectDryRun(input, [...capacityErrors, ...readErrors]);
    return {
      confirmed: true,
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      projectedRows,
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first write.
  assertTikTokBulkCapacity(
    TOOL_NAME,
    input.items.length,
    tiktokBulkBuckets.bulkUpdate(session.tiktokService, input.entityType, input.items)
  );

  const payloads = input.items.map((it) => it.data ?? {});
  const confirmed = await elicitBulkMutationConfirmation({
    count: input.items.length,
    entityLabel: input.entityType,
    summary: "Applying field updates across multiple TikTok Ads entities.",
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

  const { tiktokService, boundAdvertiserId } = session;
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  const entityType = input.entityType as TikTokEntityType;
  markDispatched();
  const bulkResult = await tiktokService.bulkUpdateEntities(entityType, input.items, context);
  // A row reports the fields it wrote, not the entity (#514). ad/update/
  // answers with the ad in another shape than it was sent (`creatives`), so an
  // ad's values are the ones sent.
  const results = bulkResult.results.map(({ entity, ...row }, i) => {
    const { data } = input.items[i]!;
    return row.success
      ? {
          ...row,
          ...buildAcceptedValues(
            entityType === "ad" ? undefined : entity,
            data,
            writtenFields(entityType, data)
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

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates the batch (every
 * item must target a non-empty entityId and carry a non-empty data payload) and
 * projects the would-be effect (an N-item update of one entity kind). TikTok has
 * no native bulk validate, so both axes are symbolic. Pure (no I/O):
 * `foundErrors` carries what the capacity check and the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  foundErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...foundErrors,
    ...input.items.flatMap((item, i) => itemErrors(input.entityType, item, i)),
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
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "tiktok.bulk_update_entities.v1",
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
      label: "Bulk update campaign budgets",
      input: {
        entityType: "campaign",
        advertiserId: "1234567890",
        items: [
          { entityId: "1800111111111", data: { budget: 150 } },
          { entityId: "1800222222222", data: { budget: 250 } },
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
