// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import { getBulkEntityTypeEnum, type TtdEntityType } from "../utils/entity-mapping.js";
import {
  entityTargetConflicts,
  addParentValidationIssue,
  mergeParentIdsIntoData,
} from "../utils/parent-id-validation.js";
import {
  BulkOperationResultWithOutcomeSchema,
  elicitBulkMutationConfirmation,
  findTerminalTransitions,
  terminalStatusValuesFor,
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
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  buildWrittenValues,
  payloadFieldPaths,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  BulkProjectedRow,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update TTD Entities";
const TOOL_DESCRIPTION = `Update multiple The Trade Desk entities of the same type in a single batch operation.

**Supported entity types for bulk update:** ${getBulkEntityTypeEnum().join(", ")}

Provide an array of update items, each with an entityId and data payload. Partial failures are reported per-item.

**Updates are partial:** TTD's PUT changes only the properties you send; everything you omit is left as is. Send just the fields you want to change — do not copy a full GET response into \`data\` (TTD advises against it, and deprecated properties in a GET payload are rejected with 410 Gone). **Arrays replace:** an array you send replaces the entity's current array, so to add items GET the current array first and send the merged list.

Each row reports the fields it wrote (\`changed\`: field and new value, from TTD's answer) instead of the whole entity. Preview change reads each item and lists its changes with previous values under \`projectedRows\`.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z
      .enum(getBulkEntityTypeEnum())
      .describe("Type of entities to update (campaign or adGroup)"),
    advertiserId: z
      .string()
      .optional()
      .describe("Advertiser ID for all items (required for campaign/adGroup)"),
    campaignId: z.string().optional().describe("Campaign ID for all items (required for adGroup)"),
    items: z
      .array(
        z.object({
          entityId: z.string().min(1).describe("Entity ID to update"),
          data: z.record(z.string(), z.any()).describe("Entity data fields to update"),
        })
      )
      .min(1)
      .max(50)
      .describe("Array of update items (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation or writing. No entities are updated."
      ),
  })
  .superRefine((input, ctx) => {
    input.items.forEach((item, index) => {
      addParentValidationIssue(
        ctx,
        input.entityType as TtdEntityType,
        input as Record<string, unknown>,
        item.data,
        ["items", index]
      );
    });
  })
  .describe("Parameters for bulk updating TTD entities");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    entityType: z.string(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          index: z.number().describe("Index of the item in the input array"),
          entityId: z.string().describe("Entity ID that was targeted"),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-item results. An applied row lists each field it sent under `changed` (dot paths of `data`, `new` from TTD's answer to the PUT; no `previous`, because the entity is not read before the write: a dry run shows it); a failed row has none. Read the entity with ttd_get_entity for its other fields."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the sent fields that would change (`changed`, previous from a GET, new from `data`), or `error` when the item is invalid or could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TTD request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk entity update results");

type BulkUpdateInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

function targetConflicts(input: BulkUpdateInput) {
  return input.items.flatMap((item, i) =>
    entityTargetConflicts({ ...input, entityId: item.entityId }, item.data, `items.${i}.data`)
  );
}

/**
 * The write outcome (#422): a failure before the TTD requests (capacity,
 * validation, a declined or unanswerable confirmation) is a refusal with
 * evidence; the batch's own outcome follows from its rows (`bulkWriteOutcome`); a
 * dry run states none.
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateOutput> {
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateEntities(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateEntities(
  input: BulkUpdateInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BulkUpdateOutput> {
  // Effect-class write: a bulk batch of N mutations is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  // One partial PUT per item, one token each on `ttd:client:{quotaClient}`
  // (TtdService.bulkUpdateEntities → updateEntity). A dry run reads each item
  // instead, also one token each.
  const { ttdService } = resolveSessionServices(sdkContext);
  const capacityCheck = ttdService.bulkCapacityCheck(TOOL_NAME, input.items.length, [1]);

  if (input.dry_run === true) {
    const { dryRun, projectedRows } = await buildBulkEffectDryRun(
      input,
      bulkCapacityDryRunErrors([capacityCheck]),
      ttdService,
      context
    );
    return {
      confirmed: true,
      entityType: input.entityType,
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

  // Refuse a batch the rate limiter cannot admit in time — before the
  // confirmation prompt and before any upstream call.
  assertBulkCapacityAll([capacityCheck]);

  const payloads = input.items.map((it) => it.data ?? {});
  // An item that sets a terminal status (registry.json `terminalStatusValues`)
  // turns the one prompt into an irreversible confirmation for the whole batch,
  // listing those items; it is refused when the client cannot answer.
  const terminalItems = findTerminalTransitions(
    TERMINAL_STATUS_VALUES,
    input.items.map((it) => ({ id: it.entityId, payload: it.data ?? {} }))
  );
  const confirmed = await elicitBulkMutationConfirmation({
    count: input.items.length,
    entityLabel: input.entityType,
    summary:
      "Applying field updates across multiple entities (partial PUT: only the sent fields change).",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityId),
    terminalItems,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      entityType: input.entityType,
      totalRequested: input.items.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const items = input.items.map((item) => ({
    ...item,
    data: mergeParentIdsIntoData(item.data, input as Record<string, unknown>),
  }));

  markDispatched();
  const { results } = await ttdService.bulkUpdateEntities(
    input.entityType as TtdEntityType,
    items,
    context
  );

  const succeeded = results.filter((r) => r.success).length;
  const failureCount = items.length - succeeded;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: items.length,
      succeeded,
      failed: failureCount,
      partial_success: succeeded > 0 && failureCount > 0,
    },
  };

  return {
    confirmed: true,
    entityType: input.entityType,
    totalRequested: items.length,
    successCount: succeeded,
    failureCount,
    // A row reports the fields it sent and wrote, not the entity (#514). The
    // parent ids merged into `data` are not the caller's change.
    results: results.map((r, i) => ({
      index: i,
      entityId: input.items[i].entityId,
      success: r.success,
      ...(r.success ? buildWrittenValues(r.entity, payloadFieldPaths(input.items[i].data)) : {}),
      error: r.error,
      outcome: r.outcome!,
    })),
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Effect dry-run for `bulk_update_entities`. Validates the batch (every item
 * must target a non-empty entityId and carry a non-empty data payload), reads
 * each valid item (GET only, the read the execute path makes before its PUT)
 * to project the fields it would change (`projectedRows`), and projects the
 * would-be effect (an N-item update of one entity kind). TTD has no native
 * bulk validate, so validation and the effect are symbolic. A batch the rate
 * limiter would refuse is not read.
 */
async function buildBulkEffectDryRun(
  input: BulkUpdateInput,
  capacityErrors: DryRunValidationError[],
  ttdService: ReturnType<typeof resolveSessionServices>["ttdService"],
  context: RequestContext
): Promise<{ dryRun: EffectDryRunResult; projectedRows: BulkProjectedRow[] }> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const projectedRows: BulkProjectedRow[] = [];
  for (const [i, item] of input.items.entries()) {
    const structural: DryRunValidationError[] = [];
    if (!item.entityId || item.entityId.trim().length === 0) {
      structural.push({
        code: "INVALID_ENTITY_ID",
        message: `items[${i}].entityId must be a non-empty entity ID`,
        field: `items.${i}.entityId`,
      });
    }
    if (!item.data || typeof item.data !== "object" || Object.keys(item.data).length === 0) {
      structural.push({
        code: "EMPTY_UPDATE",
        message: `items[${i}].data must contain at least one field to update`,
        field: `items.${i}.data`,
      });
    }
    validationErrors.push(...structural);
    if (structural.length > 0) {
      projectedRows.push({
        index: i,
        entityId: item.entityId || undefined,
        projected: true,
        error: structural.map((e) => e.message).join("; "),
      });
      continue;
    }
    if (capacityErrors.length > 0) {
      projectedRows.push({
        index: i,
        entityId: item.entityId,
        projected: true,
        error: "not read: the batch exceeds the rate limiter's capacity",
      });
      continue;
    }
    try {
      const current = await ttdService.getEntity(
        input.entityType as TtdEntityType,
        item.entityId,
        context
      );
      projectedRows.push({
        index: i,
        entityId: item.entityId,
        projected: true,
        ...buildChangedValues(current, item.data, payloadFieldPaths(item.data)),
      });
    } catch (err: any) {
      const message = `items[${i}]: could not read the current ${input.entityType} ${item.entityId}: ${err?.message ?? String(err)}`;
      validationErrors.push({
        code: "ENTITY_READ_FAILED",
        message,
        field: `items.${i}.entityId`,
      });
      projectedRows.push({ index: i, entityId: item.entityId, projected: true, error: message });
    }
  }

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType, requested: input.items.length },
  };

  const dryRun = assertGovernedEffectDryRun(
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
  return { dryRun, projectedRows };
}

export function bulkUpdateEntitiesResponseFormatter(result: BulkUpdateOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk-updating ${String(n)} ${result.entityType}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were updated.` +
          (errs ? `\n${errs}` : "") +
          ((result.projectedRows ?? []).length > 0
            ? `\n\nProjected changes (NOT applied; a preview only):\n${JSON.stringify(result.projectedRows, null, 2)}`
            : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Bulk update of ${result.totalRequested} ${result.entityType}(s) cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk update ${result.entityType}: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed\n\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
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
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.bulk_update_entities.v1",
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
      label: "Update 2 ad groups with new bid CPMs",
      input: {
        entityType: "adGroup",
        advertiserId: "adv123abc",
        campaignId: "camp456def",
        items: [
          {
            entityId: "adg111aaa",
            data: {
              AdGroupName: "Prospecting - Display",
              RTBAttributes: {
                BudgetSettings: { DailyBudget: { Amount: 600, CurrencyCode: "USD" } },
                BaseBidCPM: { Amount: 4.0, CurrencyCode: "USD" },
              },
            },
          },
          {
            entityId: "adg222bbb",
            data: {
              AdGroupName: "Prospecting - Video",
              RTBAttributes: {
                BudgetSettings: { DailyBudget: { Amount: 1200, CurrencyCode: "USD" } },
                BaseBidCPM: { Amount: 9.5, CurrencyCode: "USD" },
              },
            },
          },
        ],
      },
    },
    {
      label: "Update 2 campaigns with new budgets",
      input: {
        entityType: "campaign",
        advertiserId: "adv123abc",
        items: [
          {
            entityId: "camp456def",
            data: {
              CampaignName: "Q1 Brand Awareness",
              Budget: { Amount: 75000, CurrencyCode: "USD" },
              StartDate: "2025-01-01T00:00:00Z",
              EndDate: "2025-03-31T23:59:59Z",
              PacingMode: "PaceAhead",
            },
          },
          {
            entityId: "camp789ghi",
            data: {
              CampaignName: "Q1 Retargeting",
              Budget: { Amount: 30000, CurrencyCode: "USD" },
              StartDate: "2025-01-01T00:00:00Z",
              EndDate: "2025-03-31T23:59:59Z",
              PacingMode: "PaceAhead",
            },
          },
        ],
      },
    },
  ],
  logic: bulkUpdateEntitiesLogic,
  responseFormatter: bulkUpdateEntitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
