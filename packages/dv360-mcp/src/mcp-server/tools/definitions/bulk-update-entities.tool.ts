// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { runDv360UpdateDryRunDetailed } from "../utils/dry-run.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import { getUpdatableEntityTypesDynamic } from "../utils/entity-mapping-dynamic.js";
import { extractEntityIds } from "../utils/entity-id-extraction.js";
import { getEntitySchemaForOperation } from "../utils/entity-mapping-dynamic.js";
import { mergeIdsIntoData } from "../utils/parent-id-validation.js";
import {
  BulkOperationResultWithOutcomeSchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  elicitBulkMutationConfirmation,
  findTerminalTransitions,
  terminalStatusValuesFor,
  restrictToUpdateMask,
  hasSensitiveBulkField,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  updateMaskFields,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  dv360WriteOutcomeOptions,
  dv360RowFailureOutcome,
} from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  BulkProjectedRow,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update DV360 Entities";

const TOOL_DESCRIPTION =
  "Batch update up to 50 DV360 entities with updateMask discipline. " +
  "Loops through items individually (DV360 API has no native batch endpoint). " +
  "Returns partial success results — failed items do not block remaining updates. " +
  "Each row reports the fields it changed (`changed`: field, previous, new), not the whole entity; a dry run lists them under `projectedRows`. " +
  "Fetch entity-fields://dv360/{entityType} and entity-examples://dv360/{entityType} before calling.";

const EFFECT_KIND = "entities_updated";

/**
 * Input schema for bulk update entities tool
 */
export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z
      .enum(getUpdatableEntityTypesDynamic() as [string, ...string[]])
      .describe(
        "Type of entities to update. Fetch entity-fields://dv360/{entityType} for valid updateMask paths."
      ),
    advertiserId: z
      .string()
      .min(1)
      .describe("Advertiser ID (required for advertiser-scoped entities)"),
    items: z
      .array(
        z.object({
          entityId: z.string().min(1).describe("ID of the entity to update"),
          data: z
            .record(z.string(), z.any())
            .describe("Partial payload containing only the fields to update"),
          updateMask: z
            .string()
            .min(1)
            .describe("Comma-separated field paths to update (e.g. displayName,entityStatus)"),
        })
      )
      .min(1)
      .max(50)
      .describe(
        "Array of update items (max 50). Each item specifies entityId, data payload, and updateMask."
      ),
    reason: z.string().optional().describe("Reason for bulk update (audit trail)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) without prompting for confirmation or calling the DV360 API. No entities are updated."
      ),
  })
  .describe("Parameters for bulk updating DV360 entities");

/**
 * Output schema for bulk update entities tool
 */
export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    entityType: z.string().describe("Type of entities updated"),
    totalRequested: z.number().describe("Total items requested"),
    successCount: z.number().describe("Total items successfully updated"),
    failureCount: z.number().describe("Total items that failed"),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          index: z.number().describe("Index of the item in the input array"),
          entityId: z.string().describe("Entity ID that was targeted"),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-item results. An applied row lists the updateMask fields whose value changed (`changed`), from the read before the PATCH and DV360's answer; a failed row has none. Read the entity with dv360_get_entity for its other fields."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the updateMask fields that would change (`changed`, previous from the read, new from the symbolic apply), or `error` when the item could not be read or checked."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any DV360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update entities result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

function targetConflicts(input: BulkUpdateEntitiesInput) {
  return input.items.flatMap((item, i) =>
    payloadTargetConflicts(
      item.data,
      [
        { argument: "entityId", value: item.entityId, fields: [`${input.entityType}Id`] },
        // For an advertiser, `advertiserId` is the entity itself.
        ...(input.entityType === "advertiser"
          ? []
          : [{ argument: "advertiserId", value: input.advertiserId, fields: ["advertiserId"] }]),
      ],
      `items.${i}.data`
    )
  );
}

/**
 * Bulk update entities tool logic
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  // The write outcome (#422): a failure before the first DV360 write request
  // (validation, capacity, a declined or unanswerable confirmation) is a
  // refusal with evidence; the batch's own outcome follows from its rows
  // (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext);
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, () =>
    runBulkUpdateEntities(input, context, sdkContext)
  );
}

async function runBulkUpdateEntities(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined
): Promise<BulkUpdateEntitiesOutput> {
  // Effect-class write: a bulk batch of N mutations is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  // Per item: updateEntity is called WITHOUT a pre-fetched entity, so it GETs
  // (1 token) then PATCHes (1 token), both on `dv360:${advertiserId}`
  // (DV360Service.updateEntity). For entityType "advertiser" the item's own id
  // is the advertiserId the calls are keyed on.
  const { dv360Service } = resolveSessionServices(sdkContext);
  const capacityChecks = dv360Service.bulkCapacityChecks(
    TOOL_NAME,
    input.items.map((item) =>
      input.entityType === "advertiser" ? item.entityId : input.advertiserId
    ),
    [1, 1]
  );

  if (input.dry_run === true) {
    const { dryRun, projectedRows } = await buildBulkEffectDryRun(
      input,
      bulkCapacityDryRunErrors(capacityChecks),
      dv360Service,
      context
    );
    return {
      confirmed: true,
      entityType: input.entityType,
      totalRequested: input.items.length,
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
  assertBulkCapacityAll(capacityChecks);

  const payloads = input.items.map((it) => it.data ?? {});
  // An item that sets a terminal status (registry.json `terminalStatusValues`)
  // turns the one prompt into an irreversible confirmation for the whole batch,
  // listing those items; it is refused when the client cannot answer.
  const terminalItems = findTerminalTransitions(
    TERMINAL_STATUS_VALUES,
    input.items.map((it) => ({
      id: it.entityId,
      payload: restrictToUpdateMask(it.data ?? {}, it.updateMask),
    }))
  );
  const confirmed = await elicitBulkMutationConfirmation({
    count: input.items.length,
    entityLabel: input.entityType,
    summary: input.reason ?? "Applying field updates across multiple entities.",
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

  const results: BulkUpdateEntitiesOutput["results"] = [];
  let successCount = 0;
  let failureCount = 0;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    // Whether this row's PATCH request was about to leave: the read of the
    // entity and the schema checks before it send nothing that changes DV360.
    let dispatched = false;

    try {
      // Merge advertiserId and entity-specific ID into data
      const mergedData = mergeIdsIntoData(
        input.entityType,
        item.data as Record<string, unknown>,
        {
          advertiserId: input.advertiserId,
          [`${input.entityType}Id`]: item.entityId,
        } as Record<string, unknown>
      );

      // Build entityIds with advertiserId and the entity-specific ID
      const entityIds = extractEntityIds(
        {
          advertiserId: input.advertiserId,
          [`${input.entityType}Id`]: item.entityId,
        },
        input.entityType
      );

      // Read the current entity here (updateEntity would read it anyway) so
      // the row can report each masked field's previous value.
      const current = (await dv360Service.getEntity(
        input.entityType,
        entityIds,
        context
      )) as Record<string, unknown>;
      const updated = await dv360Service.updateEntity(
        input.entityType,
        entityIds,
        mergedData,
        item.updateMask,
        context,
        current,
        () => {
          dispatched = true;
        }
      );

      results.push({
        index: i,
        entityId: item.entityId,
        success: true,
        outcome: "applied",
        ...buildChangedValues(current, updated, updateMaskFields(item.updateMask)),
      });
      successCount++;
    } catch (error: any) {
      results.push({
        index: i,
        entityId: item.entityId,
        success: false,
        outcome: dv360RowFailureOutcome(error, dispatched),
        error: error.message || String(error),
      });
      failureCount++;
    }
  }

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.items.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
      // Record the operator-supplied audit reason into the governed effect
      // summary (finding M1) so it survives into the tool response / audit log.
      ...(input.reason ? { reason: input.reason } : {}),
    },
  };

  return {
    confirmed: true,
    entityType: input.entityType,
    totalRequested: input.items.length,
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
 * Structural per-item checks for the dry-run (entityId / updateMask / data
 * presence), which the per-entity schema does not cover. The schema check is
 * {@link validateBulkUpdateItemAgainstCurrent}. Pure (no I/O).
 */
function validateBulkUpdateItemStructure(
  item: BulkUpdateEntitiesInput["items"][number],
  index: number
): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];

  if (!item.entityId || item.entityId.trim().length === 0) {
    errors.push({
      code: "INVALID_ENTITY_ID",
      message: `items[${index}].entityId must be a non-empty entity id`,
      field: `items.${index}.entityId`,
    });
  }
  if (!item.updateMask || item.updateMask.trim().length === 0) {
    errors.push({
      code: "EMPTY_UPDATE_MASK",
      message: `items[${index}].updateMask must list at least one field path`,
      field: `items.${index}.updateMask`,
    });
  }
  if (!item.data || typeof item.data !== "object" || Object.keys(item.data).length === 0) {
    errors.push({
      code: "EMPTY_UPDATE",
      message: `items[${index}].data must contain at least one field to update`,
      field: `items.${index}.data`,
    });
    // No data to schema-check — return the structural errors gathered so far.
    return errors;
  }

  return errors;
}

/**
 * Validate one item as an UPDATE, the way `dv360_update_entity`'s dry run does
 * and the execute path (`DV360Service.updateEntity`) does: read the current
 * entity, overlay the item's `updateMask` fields, and check the result against
 * the per-entity update schema. An item carries only the fields to change, so
 * checking it alone against the schema (which requires every field of the full
 * resource) would reject every partial update.
 */
async function validateBulkUpdateItemAgainstCurrent(
  input: BulkUpdateEntitiesInput,
  item: BulkUpdateEntitiesInput["items"][number],
  index: number,
  dv360Service: Parameters<typeof runDv360UpdateDryRunDetailed>[1],
  context: RequestContext
): Promise<{ errors: DryRunValidationError[]; row: BulkProjectedRow }> {
  const merged = mergeIdsIntoData(
    input.entityType,
    item.data as Record<string, unknown>,
    {
      advertiserId: input.advertiserId,
      [`${input.entityType}Id`]: item.entityId,
    } as Record<string, unknown>
  );
  const ids = extractEntityIds(
    { advertiserId: input.advertiserId, [`${input.entityType}Id`]: item.entityId },
    input.entityType
  );

  const prefix = (message: string, path?: string): string =>
    `items[${index}]${path ? "." + path : ""}: ${message}`;
  const fieldOf = (path?: string): string => (path ? `items.${index}.${path}` : `items.${index}`);

  try {
    const { result, current, applied } = await runDv360UpdateDryRunDetailed(
      { entityType: input.entityType, ids, data: merged, updateMask: item.updateMask },
      dv360Service,
      context,
      (entityType, applied) => {
        const errors: DryRunValidationError[] = [];
        try {
          getEntitySchemaForOperation(entityType, "update").parse(applied);
        } catch (err: any) {
          if (err?.issues && Array.isArray(err.issues)) {
            for (const issue of err.issues) {
              const path = Array.isArray(issue.path) ? issue.path.join(".") : undefined;
              errors.push({
                code: issue.code ?? "ZOD",
                message: prefix(issue.message ?? String(err), path),
                field: fieldOf(path),
              });
            }
          } else {
            errors.push({ code: "ZOD", message: prefix(err?.message ?? String(err)) });
          }
        }
        return errors;
      }
    );
    const errors = result.validationErrors.map((e) =>
      e.field?.startsWith("items.")
        ? e
        : { ...e, message: prefix(e.message), field: fieldOf(e.field) }
    );
    const row: BulkProjectedRow =
      errors.length > 0
        ? {
            index,
            entityId: item.entityId,
            projected: true,
            error: errors.map((e) => e.message).join("; "),
          }
        : {
            index,
            entityId: item.entityId,
            projected: true,
            // `current` is the read before the apply; `applied` the symbolic
            // post-state.
            ...(current
              ? buildChangedValues(current, applied, updateMaskFields(item.updateMask))
              : {}),
          };
    return { errors, row };
  } catch (err: any) {
    // The current entity could not be read (not found, no access): the update
    // cannot be checked, and would fail at execute.
    const message = prefix(
      `could not read the current ${input.entityType}: ${err?.message ?? err}`
    );
    return {
      errors: [{ code: "ENTITY_READ_FAILED", message, field: fieldOf("entityId") }],
      row: { index, entityId: item.entityId, projected: true, error: message },
    };
  }
}

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates every item as
 * an update of its current entity (see
 * {@link validateBulkUpdateItemAgainstCurrent}) and projects the would-be effect
 * (an N-item update of one entity kind). DV360 has no native bulk validate, so
 * both axes are symbolic; the only I/O is one read per item, which the
 * capacity check already counts.
 */
async function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  capacityErrors: DryRunValidationError[],
  dv360Service: Parameters<typeof runDv360UpdateDryRunDetailed>[1],
  context: RequestContext
): Promise<{ dryRun: EffectDryRunResult; projectedRows: BulkProjectedRow[] }> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const projectedRows: BulkProjectedRow[] = [];
  for (const [i, item] of input.items.entries()) {
    const structural = validateBulkUpdateItemStructure(item, i);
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
    // A batch the limiter cannot admit is already refused; reading each entity
    // for it would send (and reserve) the calls the refusal exists to prevent.
    if (capacityErrors.length > 0) {
      projectedRows.push({
        index: i,
        entityId: item.entityId,
        projected: true,
        error: "not read: the batch exceeds the rate limiter's capacity",
      });
      continue;
    }
    const { errors, row } = await validateBulkUpdateItemAgainstCurrent(
      input,
      item,
      i,
      dv360Service,
      context
    );
    validationErrors.push(...errors);
    projectedRows.push(row);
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

/**
 * Format response for MCP client
 */
export function bulkUpdateEntitiesResponseFormatter(
  result: BulkUpdateEntitiesOutput
): McpTextContent[] {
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
  const summary = `Bulk update ${result.entityType}: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`;

  const successResults = result.results.filter((r) => r.success);
  const failedResults = result.results.filter((r) => !r.success);

  let responseText = summary;

  if (successResults.length > 0) {
    responseText += `\n\nSuccessful updates:\n${JSON.stringify(successResults, null, 2)}`;
  }

  if (failedResults.length > 0) {
    responseText += `\n\nFailed updates:\n${JSON.stringify(failedResults, null, 2)}`;
  }

  responseText +=
    "\n\nNote: Each item's updateMask determines which fields are written. " +
    "Fields not in the updateMask are left unchanged.";

  responseText += `\n\nTimestamp: ${result.timestamp}`;

  return [
    {
      type: "text" as const,
      text: responseText,
    },
  ];
}

/**
 * Bulk Update Entities Tool Definition
 */
export const bulkUpdateEntitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkUpdateEntitiesInputSchema,
  outputSchema: BulkUpdateEntitiesOutputSchema,
  inputExamples: [
    {
      label: "Bulk update line item bids and budgets",
      input: {
        entityType: "lineItem",
        advertiserId: "1234567",
        items: [
          {
            entityId: "5678901",
            data: {
              bidStrategy: {
                fixedBid: { bidAmountMicros: "6000000" },
              },
            },
            updateMask: "bidStrategy.fixedBid.bidAmountMicros",
          },
          {
            entityId: "5678902",
            data: {
              bidStrategy: {
                fixedBid: { bidAmountMicros: "4000000" },
              },
            },
            updateMask: "bidStrategy.fixedBid.bidAmountMicros",
          },
        ],
        reason: "Bid optimization — adjusting CPMs based on pacing",
      },
    },
    {
      label: "Bulk rename insertion orders",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567",
        items: [
          {
            entityId: "4445551",
            data: { displayName: "IO - Display Prospecting (Updated)" },
            updateMask: "displayName",
          },
          {
            entityId: "4445552",
            data: { displayName: "IO - Video Retargeting (Updated)" },
            updateMask: "displayName",
          },
        ],
        reason: "Naming convention update",
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "dv360.bulk_update_entities.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: bulkUpdateEntitiesLogic,
  responseFormatter: bulkUpdateEntitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
