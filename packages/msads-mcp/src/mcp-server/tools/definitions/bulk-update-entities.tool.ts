// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { assertMsAdsAccountScope } from "../utils/account-scope.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMsAdsChunkedBulkCapacity,
  chunkedBulkCapacityDryRunError,
  withBulkCapacityError,
} from "../utils/bulk-capacity.js";
import {
  getEntityConfig,
  getEntityTypeEnum,
  type MsAdsEntityType,
} from "../utils/entity-mapping.js";
import {
  parentIdInputFields,
  parentTargets,
  resolveParentId,
  validateParentId,
} from "../utils/parent-ids.js";
import {
  McpError,
  JsonRpcErrorCode,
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
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildWrittenValues,
  payloadFieldPaths,
  projectBulkRows,
  formatProjectedRows,
  payloadTargetConflicts,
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

const TOOL_NAME = "msads_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update Microsoft Ads Entities";
const TOOL_DESCRIPTION = `Batch update multiple Microsoft Advertising entities.

Each item must include the Id field. Only include fields you want to change.

All items in one call belong to one parent, sent as the request-body parent element
Microsoft Ads' Update operation requires: campaign and adExtension need \`accountId\`,
adGroup needs \`campaignId\`, ad and keyword need \`adGroupId\`. budget, label and
audience take no parent.

Each applied row lists the fields it sent (\`changed\`: field and new value). Preview change reads
the entities and lists the changes with previous values under \`projectedRows\`.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    items: z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .describe("Array of entity data objects with Id and fields to update"),
    ...parentIdInputFields,
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads the entities (no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation. No entities are updated."
      ),
  })
  .describe("Parameters for bulk updating Microsoft Ads entities");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        z.object({
          index: z.number().describe("Zero-based position of the item in the request's `items`"),
          success: z.boolean(),
          entityId: z
            .string()
            .optional()
            .describe("Created ID (create) or targeted ID (update); absent when unknown"),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          errorCode: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` when Microsoft Ads' answer confirms it, `refused` when nothing was sent for it, otherwise `unknown` (an item listed in PartialErrors, a 2xx that does not confirm it)."
          ),
        })
      )
      .describe(
        "Per-item outcome, one per input item, in request order. An applied row lists each field it sent under `changed` (`new` as sent: Microsoft Ads answers an Update without the entity; no `previous`, because the entity is not read before the write: a dry run shows it)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the sent fields that would change (`changed`, previous from a read and left out when the read does not return the field, new from the item), or `error` when the item is invalid or could not be read."
      ),
    entityType: z.string(),
    totalItems: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  // The write outcome (#422, #444): see bulkCreateEntitiesLogic.
  guardBeforeWrite(input.dry_run, () => assertMsAdsAccountScope(sdkContext, input.accountId));
  // Effect-class write: a bulk batch of N mutations is governed as a single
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
    const capacityError = chunkedBulkCapacityDryRunError(
      msadsService.quotaScope,
      input.entityType,
      input.items.length,
      "items"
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
    const items = input.items as Array<Record<string, unknown>>;
    const read = chunkedEntityReader(msadsService, entityType, items.map(itemId), params, context);
    const { projectedRows, readErrors } = await projectBulkRows(
      items.map((item, i) => {
        const errors = itemErrors(input, item, i);
        return {
          entityId: itemId(item),
          invalid: errors.length ? errors.map((e) => e.message).join("; ") : undefined,
          errorField: `items.${i}.Id`,
          read: async () => buildReadChanges(await read(itemId(item)), item, writtenFields(item)),
        };
      }),
      skipReason
    );
    const dryRun = withBulkCapacityError(buildBulkEffectDryRun(input, readErrors), capacityError);
    return {
      confirmed: true,
      results: [],
      entityType: input.entityType,
      totalItems: 0,
      successCount: 0,
      failureCount: 0,
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  return withMsAdsWriteOutcome(async (markDispatched) => {
    // MSAds items are flat records (e.g. { Id: 123, DailyBudget: 100 }) — the
    // whole row IS the payload, no .data wrapper.
    const items = input.items as Array<Record<string, unknown>>;
    // Refuse before prompting what the dry run reports as failing: a missing
    // request-body parent ID, or an item that names no entity or two of them.
    const batchErrors = [
      ...validateParentId(input),
      ...items.flatMap((item, i) => itemErrors(input, item, i)),
    ];
    if (batchErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid bulk update payload: ${batchErrors.map((e) => e.message).join("; ")}`
      );
    }
    // Refuse a batch the rate limiter cannot admit in time — before the prompt
    // and before the first Update. One 3-token write per batchLimit-sized
    // chunk, on both quota buckets.
    assertMsAdsChunkedBulkCapacity(
      TOOL_NAME,
      msadsService.quotaScope,
      input.entityType,
      items.length
    );

    // An item that sets a terminal status (registry.json `terminalStatusValues`)
    // turns the one prompt into an irreversible confirmation for the whole batch,
    // listing those items; it is refused when the client cannot answer.
    const terminalItems = findTerminalTransitions(
      TERMINAL_STATUS_VALUES,
      items.map((it) => ({ id: String(it.Id ?? it.id ?? "(unknown)"), payload: it }))
    );
    const confirmed = await elicitBulkMutationConfirmation({
      count: items.length,
      entityLabel: input.entityType,
      summary: "Applying field updates across multiple Microsoft Ads entities.",
      hasSensitiveFieldChange: hasSensitiveBulkField(items),
      impactPreview: items.map((it) => String(it.Id ?? it.id ?? "(unknown)")),
      terminalItems,
      sdkContext,
    });
    if (!confirmed) {
      return {
        confirmed: false,
        declineReason: "user_declined",
        results: [],
        entityType: input.entityType,
        totalItems: items.length,
        successCount: 0,
        failureCount: 0,
        timestamp: new Date().toISOString(),
        dispatchedCapability,
        writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
      };
    }

    markDispatched();
    const results = await msadsService.bulkUpdateEntities(
      input.entityType as MsAdsEntityType,
      input.items,
      context,
      resolveParentId(input)
    );

    // Microsoft Ads returns HTTP 200 even when items are rejected; the service
    // maps each batch's PartialErrors back to per-item outcomes, so the effect
    // reports the real outcome rather than blanket success.
    const requested = input.items.length;
    const succeeded = results.filter((r) => r.success).length;
    const failed = requested - succeeded;
    const effect: EffectResult = {
      effectKind: EFFECT_KIND,
      summary: {
        entity_kind: input.entityType,
        requested,
        succeeded,
        failed,
        partial_success: succeeded > 0 && failed > 0,
      },
    };

    return {
      confirmed: true,
      // A row reports the fields it sent, not the entity (#514).
      results: results.map((r) => {
        const item = items[r.index];
        return r.success && r.outcome === "applied" && item
          ? { ...r, ...buildWrittenValues(item, writtenFields(item)) }
          : r;
      }),
      entityType: input.entityType,
      totalItems: input.items.length,
      successCount: succeeded,
      failureCount: failed,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(results),
    };
  });
}

/** The id an item targets, as a string; `""` when it has none. */
function itemId(item: Record<string, unknown>): string {
  return String(item?.Id ?? item?.id ?? "").trim();
}

/** The fields an item changes: everything it sends but the id. */
function writtenFields(item: Record<string, unknown>): string[] {
  return payloadFieldPaths(item).filter((f) => f !== "Id" && f !== "id");
}

/** What is structurally wrong with one item; such an item is not read. */
function itemErrors(
  input: BulkUpdateEntitiesInput,
  item: Record<string, unknown>,
  i: number
): DryRunValidationError[] {
  if (!item || typeof item !== "object" || Object.keys(item).length === 0) {
    return [
      {
        code: "EMPTY_UPDATE",
        message: `items[${i}] must be a non-empty entity record`,
        field: `items.${i}`,
      },
    ];
  }
  if (itemId(item).length === 0) {
    return [
      {
        code: "MISSING_ID",
        message: `items[${i}] must include an Id to target for update`,
        field: `items.${i}.Id`,
      },
    ];
  }
  // `Id` and `id` both name the row, and the parents are the call's.
  return payloadTargetConflicts(
    item,
    [{ argument: `items[${i}].Id`, value: itemId(item), fields: ["Id"] }, ...parentTargets(input)],
    `items.${i}`
  );
}

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates the batch (every
 * item must be a non-empty record carrying an Id/id to target) and projects the
 * would-be effect (an N-item update of one entity kind). Microsoft Ads has no
 * native bulk validate, so both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...validateParentId(input),
    ...readErrors,
    ...(input.items as Array<Record<string, unknown>>).flatMap((item, i) =>
      itemErrors(input, item, i)
    ),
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
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk-updating ${String(n)} ${result.entityType}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were updated.` +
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
        text: `Bulk update of ${result.totalItems} ${result.entityType} entities cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const succeeded = result.results.filter((r) => r.success === true).length;
  const failed = result.results.length - succeeded;
  const failedNote = failed > 0 ? ` (${failed} rejected by Microsoft Ads)` : "";
  return [
    {
      type: "text" as const,
      text: `Bulk updated ${succeeded}/${result.totalItems} ${result.entityType} entities${failedNote}\n\nResults:\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
    idempotentHint: true,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.bulk_update_entities.v1",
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
        accountId: "789012",
        items: [
          { Id: 123, DailyBudget: 100.0 },
          { Id: 456, DailyBudget: 200.0 },
        ],
      },
    },
  ],
  logic: bulkUpdateEntitiesLogic,
  responseFormatter: bulkUpdateEntitiesResponseFormatter,
  // results holds raw batch responses (incl. BatchErrors text), printed in block 0. dryRun is symbolic over caller input.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
