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
  BulkOperationResultWithOutcomeSchema,
  elicitBulkMutationConfirmation,
  findTerminalTransitions,
  terminalStatusValuesFor,
  hasSensitiveBulkField,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildAcceptedValues,
  buildChangedValues,
  payloadFieldPaths,
  projectBulkRows,
  formatProjectedRows,
  formatRowChanges,
  assertNoTargetConflicts,
  withTargetConflicts,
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
import { pinterestPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "pinterest_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Pinterest Bulk Update Entities";
const TOOL_DESCRIPTION = `Batch update multiple Pinterest Ads entities of the same type.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Each item must include an \`entityId\` and a \`data\` object with the fields to update, as \`pinterest_update_entity\` takes them: money is integer micro-currency (50.00 = \`50000000\`) and times are integer Unix seconds. The ad account comes from \`adAccountId\`.

Updates are sent one request each, at most 5 at a time. Max 50 items per call.

Each applied row lists the fields it wrote (\`changed\`: field and new value). Preview change reads each entity and lists the changes with previous values under \`projectedRows\`.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    adAccountId: z.string().min(1).describe("Pinterest ad account ID"),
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
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation or writing. No entities are updated."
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
        "Per-item results. An applied row lists each field it sent under `changed` (dot paths of `data`, `new` from Pinterest's answer; no `previous`, because the entity is not read before the write: a dry run shows it); a failed row has none."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Pinterest request stopped it (validation, capacity, account scope, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

function targetConflicts(input: BulkUpdateEntitiesInput) {
  return input.items.flatMap((item, i) =>
    pinterestPayloadConflicts({ ...input, entityId: item.entityId }, item.data, `items.${i}.data`)
  );
}

export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext, () => 0);
  return withPinterestWriteOutcome((markDispatched) =>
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
      input.items.length,
      pinterestBulkBuckets.perItemWrite(pinterestService.quotaScope, input.adAccountId),
      "items"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.items.map((item, i) => ({
        entityId: item.entityId,
        invalid: itemErrors(item, i).length
          ? itemErrors(item, i)
              .map((e) => e.message)
              .join("; ")
          : undefined,
        errorField: `items.${i}.entityId`,
        read: async () => {
          const current = await pinterestService.getEntity(
            input.entityType as PinterestEntityType,
            { adAccountId: input.adAccountId },
            item.entityId,
            context
          );
          return buildChangedValues(current, item.data, payloadFieldPaths(item.data));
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
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first write.
  assertPinterestBulkCapacity(
    TOOL_NAME,
    input.items.length,
    pinterestBulkBuckets.perItemWrite(pinterestService.quotaScope, input.adAccountId)
  );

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
    summary: "Applying field updates across multiple Pinterest Ads entities.",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityId),
    terminalItems,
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

  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  markDispatched();
  const bulkResult = await pinterestService.bulkUpdateEntities(
    input.entityType as PinterestEntityType,
    { adAccountId: input.adAccountId },
    input.items,
    context
  );

  const totalSucceeded = bulkResult.results.filter((r) => r.success).length;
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
    // A row reports the fields it sent and wrote, not the entity (#514). `id`
    // is the route's, not the caller's change.
    results: bulkResult.results.map((r, i) => ({
      entityId: r.entityId,
      success: r.success,
      ...(r.success
        ? buildAcceptedValues(
            r.entity,
            input.items[i].data,
            payloadFieldPaths(input.items[i].data).filter((f) => f !== "id")
          )
        : {}),
      error: r.error,
      outcome: r.outcome,
    })),
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(bulkResult.results),
  };
}

/** What is structurally wrong with one item; such an item is not read. */
function itemErrors(
  item: BulkUpdateEntitiesInput["items"][number],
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
  }
  return errors;
}

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates the batch (every
 * item must target a non-empty entityId and carry a non-empty data payload) and
 * projects the would-be effect (an N-item update of one entity kind). Pinterest
 * has no native bulk validate, so both axes are symbolic. Pure (no I/O):
 * `errors` carries what the capacity check and the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  errors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...errors, ...input.items.flatMap(itemErrors)];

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
      lines.push(`  ${r.entityId}: SUCCESS ${formatRowChanges(r)}`.trimEnd());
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
      platform: "pinterest",
      contractPlatformSlug: "pinterest",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "pinterest.bulk_update_entities.v1",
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
      label: "Bulk update campaign budgets",
      input: {
        entityType: "campaign",
        adAccountId: "1234567890",
        items: [
          { entityId: "1800111111111", data: { daily_spend_cap: 150000000 } },
          { entityId: "1800222222222", data: { daily_spend_cap: 250000000 } },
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
