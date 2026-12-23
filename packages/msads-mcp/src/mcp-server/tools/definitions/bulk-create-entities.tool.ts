// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { McpError, JsonRpcErrorCode, payloadTargetConflicts } from "@cesteral/shared";
import { assertMsAdsAccountScope } from "../utils/account-scope.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMsAdsChunkedBulkCapacity,
  chunkedBulkCapacityDryRunError,
  withBulkCapacityError,
} from "../utils/bulk-capacity.js";
import { getEntityTypeEnum, type MsAdsEntityType } from "../utils/entity-mapping.js";
import {
  parentIdInputFields,
  parentTargets,
  resolveParentId,
  validateParentId,
} from "../utils/parent-ids.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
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

const TOOL_NAME = "msads_bulk_create_entities";
const TOOL_TITLE = "Bulk Create Microsoft Ads Entities";
const TOOL_DESCRIPTION = `Batch create multiple Microsoft Advertising entities in a single operation.

Items are automatically batched per entity type limits. Each batch is sent as a separate API call.

All items in one call belong to one parent, sent as the request-body parent element
Microsoft Ads' Add operation requires: campaign and adExtension need \`accountId\`,
adGroup needs \`campaignId\`, ad and keyword need \`adGroupId\`. budget, label and
audience take no parent.`;

const EFFECT_KIND = "entities_created";

export const BulkCreateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to create"),
    items: z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .describe("Array of entity data objects to create"),
    ...parentIdInputFields,
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk create) without calling the Microsoft Ads API. No entities are created."
      ),
  })
  .describe("Parameters for bulk creating Microsoft Ads entities");

export const BulkCreateEntitiesOutputSchema = z
  .object({
    results: z
      .array(
        z.object({
          index: z.number().describe("Zero-based position of the item in the request's `items`"),
          success: z.boolean(),
          entityId: z
            .string()
            .optional()
            .describe("Created ID (create) or targeted ID (update); absent when unknown"),
          error: z.string().optional(),
          errorCode: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` when Microsoft Ads' answer confirms it, `refused` when nothing was sent for it, otherwise `unknown` (an item listed in PartialErrors, a 2xx that does not confirm it)."
          ),
        })
      )
      .describe("Per-item outcome, one per input item, in request order"),
    entityType: z.string(),
    totalItems: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entities were created."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entities_created` + scalar batch audit summary). Present on a confirmed execute. A bulk write is governed as a single batch effect — it carries no per-entity canonical snapshot."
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
  .describe("Bulk creation result");

type BulkCreateEntitiesInput = z.infer<typeof BulkCreateEntitiesInputSchema>;
type BulkCreateEntitiesOutput = z.infer<typeof BulkCreateEntitiesOutputSchema>;

export async function bulkCreateEntitiesLogic(
  input: BulkCreateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkCreateEntitiesOutput> {
  // The write outcome (#422, #444): everything from the first check to the Add
  // requests is guarded, so a failure before a request left is a refusal with
  // evidence. The batch's own outcome follows from its rows.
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

  // Symbolic dry-run: validate the batch and project the would-be effect. No API call.
  if (input.dry_run === true) {
    const dryRun = withBulkCapacityError(
      buildBulkEffectDryRun(input),
      chunkedBulkCapacityDryRunError(
        msadsService.quotaScope,
        input.entityType,
        input.items.length,
        "items"
      )
    );
    return {
      results: [],
      entityType: input.entityType,
      totalItems: 0,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  return withMsAdsWriteOutcome(async (markDispatched) => {
    // Reuse the symbolic batch validator on the execute path: the dry-run
    // branch is opt-in, so without this an empty/degenerate item (Zod's
    // z.record admits {}) would otherwise reach the platform API.
    const preflight = buildBulkEffectDryRun(input);
    if (!preflight.wouldSucceed) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid bulk create payload: ${preflight.validationErrors.map((e) => e.message).join("; ")}`
      );
    }

    // Refuse a batch the rate limiter cannot admit in time — before the first
    // Add. One 3-token write per batchLimit-sized chunk, on both quota buckets.
    assertMsAdsChunkedBulkCapacity(
      TOOL_NAME,
      msadsService.quotaScope,
      input.entityType,
      input.items.length
    );

    markDispatched();
    const results = await msadsService.bulkCreateEntities(
      input.entityType as MsAdsEntityType,
      input.items,
      context,
      resolveParentId(input)
    );

    // Microsoft Ads returns HTTP 200 even when items are rejected; the service
    // maps each batch's PartialErrors / null ids back to per-item outcomes, so the
    // effect reports the real outcome rather than blanket success.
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
      results,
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

/**
 * Symbolic effect dry-run for `bulk_create_entities`. Validates the batch
 * (every item must be a non-empty entity object — Zod's `z.record(z.unknown())`
 * admits `{}`) and projects the would-be effect (an N-item create of one
 * entity kind). Microsoft Ads has no native bulk validate, so both axes are
 * symbolic. Pure (no I/O).
 */
function buildBulkEffectDryRun(input: BulkCreateEntitiesInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...validateParentId(input)];
  input.items.forEach((item, i) => {
    if (!item || typeof item !== "object" || Object.keys(item).length === 0) {
      validationErrors.push({
        code: "EMPTY_ITEM",
        message: `items[${i}] must be a non-empty entity object`,
        field: `items.${i}`,
      });
    }
    validationErrors.push(...payloadTargetConflicts(item, parentTargets(input), `items.${i}`));
  });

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

export function bulkCreateEntitiesResponseFormatter(
  result: BulkCreateEntitiesOutput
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
          `Dry run: bulk-creating ${String(n)} ${result.entityType}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were created.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const succeeded = result.results.filter((r) => r.success === true).length;
  const failed = result.results.length - succeeded;
  const failedNote = failed > 0 ? ` (${failed} rejected by Microsoft Ads)` : "";
  return [
    {
      type: "text" as const,
      text: `Bulk created ${succeeded}/${result.totalItems} ${result.entityType} entities${failedNote}\n\nResults:\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const bulkCreateEntitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkCreateEntitiesInputSchema,
  outputSchema: BulkCreateEntitiesOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "bulk_create_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.bulk_create_entities.v1",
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
      label: "Bulk create ad groups",
      input: {
        entityType: "adGroup",
        campaignId: "123",
        items: [{ Name: "Ad Group 1" }, { Name: "Ad Group 2" }],
      },
    },
  ],
  logic: bulkCreateEntitiesLogic,
  responseFormatter: bulkCreateEntitiesResponseFormatter,
  // results holds raw batch responses (incl. BatchErrors text), printed in block 0. dryRun is symbolic over caller input.
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
