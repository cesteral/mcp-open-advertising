// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { targetConflictsOf, Cm360ProfileIdSchema } from "../utils/cm360-ids.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { formatEuPoliticalAdsWarning } from "../utils/eu-political-ads.js";
import { getEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
import { assertCM360BulkCapacity, cm360BulkCapacityDryRunError } from "../utils/bulk-capacity.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  withWriteFailureOutcome,
  BulkOperationResultWithOutcomeSchema,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { cm360WriteOutcomeOptions } from "../../../services/cm360/write-outcome.js";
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

const TOOL_NAME = "cm360_bulk_create_entities";
const TOOL_TITLE = "Bulk Create CM360 Entities";
const TOOL_DESCRIPTION = `Batch create multiple CM360 entities of the same type.

CM360 has no batch endpoint: each item is one create call, paced by the per-user rate limit (\`CM360_RATE_LIMIT_PER_MINUTE\`, default 5/min, shared by every profile of the authenticated user). A batch that cannot clear that limit within the 2-minute queue budget is refused before anything is sent, and the error carries \`itemsThatFit\` and \`retryAfterMs\`. At the default limit, 15 items fit when nothing else is queued. Preview change checks a batch against that limit before anything is sent. The schema accepts up to 50 items.`;

const EFFECT_KIND = "entities_created";

export const BulkCreateEntitiesInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to create"),
    items: z
      .array(z.record(z.string(), z.any()))
      .min(1)
      .max(50)
      .describe("Array of entity data objects to create (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk create) without calling the CM360 API. No entities are created."
      ),
  })
  .describe("Parameters for bulk entity creation");

export const BulkCreateEntitiesOutputSchema = z
  .object({
    successCount: z.number().describe("Number of items that succeeded"),
    failureCount: z.number().describe("Number of items that failed"),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.extend({
          index: z.number(),
        })
      )
      .describe("Per-item results"),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any CM360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk creation result");

type BulkCreateEntitiesInput = z.infer<typeof BulkCreateEntitiesInputSchema>;
type BulkCreateEntitiesOutput = z.infer<typeof BulkCreateEntitiesOutputSchema>;

function targetConflicts(input: BulkCreateEntitiesInput) {
  return input.items.flatMap((item, i) =>
    targetConflictsOf({ ...input, entityId: undefined }, item, `items.${i}`)
  );
}

export async function bulkCreateEntitiesLogic(
  input: BulkCreateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkCreateEntitiesOutput> {
  // The write outcome (#422): a failure before the first CM360 write request
  // (validation, capacity) is a refusal with evidence; the batch's own outcome
  // follows from its rows (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runBulkCreateEntities(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
    runBulkCreateEntities(input, context, sdkContext, markDispatched)
  );
}

async function runBulkCreateEntities(
  input: BulkCreateEntitiesInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<BulkCreateEntitiesOutput> {
  // Effect-class write: a bulk batch of N mutations is governed as a single
  // batch effect, not one canonical entity. Snapshot-level bulk governance is
  // deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // The per-user rate-limit key comes from the session, so resolve it before
  // the capacity projection (dry-run and execute alike).
  const { cm360Service } = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch and project the would-be effect. No API call.
  if (input.dry_run === true) {
    // Parity with the execute path's assertCM360BulkCapacity refusal below.
    const capacityError = cm360BulkCapacityDryRunError(
      TOOL_NAME,
      "create",
      cm360Service.quotaUser,
      input.items.length,
      "items"
    );
    const dryRun = buildBulkEffectDryRun(input, capacityError ? [capacityError] : []);
    return {
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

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

  // One POST per item on `cm360:user:{quotaUser}`. Refuse a batch that cannot
  // clear the rate limit within the queue budget before sending anything.
  assertCM360BulkCapacity(TOOL_NAME, "create", cm360Service.quotaUser, input.items.length);

  // Every check that refuses is behind us: from here the rows may send writes.
  markDispatched();
  const bulkResults = await cm360Service.bulkCreateEntities(
    input.entityType as CM360EntityType,
    input.profileId,
    input.items,
    context
  );

  let created = 0;
  let failed = 0;
  const results = bulkResults.map((r, i) => {
    if (r.success) {
      created++;
      return {
        index: i,
        success: true,
        outcome: r.outcome,
        entity: r.entity as unknown as Record<string, any>,
      };
    }
    failed++;
    return { index: i, success: false, outcome: r.outcome, error: r.error };
  });

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.items.length,
      succeeded: created,
      failed,
      partial_success: created > 0 && failed > 0,
    },
  };

  return {
    successCount: created,
    failureCount: failed,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `bulk_create_entities`. Validates the batch
 * (every item must be a non-empty entity object — Zod's `z.record(z.any())`
 * admits `{}`) and projects the would-be effect (an N-item create of one
 * entity kind). CM360 has no native bulk validate, so both axes are symbolic.
 * `extraErrors` carries the dry-run-only rate-limit capacity finding (the
 * execute path reuses this as a payload preflight and refuses capacity
 * separately, with `RateLimited`). Pure (no I/O).
 */
function buildBulkEffectDryRun(
  input: BulkCreateEntitiesInput,
  extraErrors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  input.items.forEach((item, i) => {
    if (!item || typeof item !== "object" || Object.keys(item).length === 0) {
      validationErrors.push({
        code: "EMPTY_ITEM",
        message: `items[${i}] must be a non-empty entity object`,
        field: `items.${i}`,
      });
    }
  });
  validationErrors.push(...extraErrors);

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
  result: BulkCreateEntitiesOutput,
  input?: Pick<BulkCreateEntitiesInput, "entityType" | "items">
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
          `Dry run: bulk-creating ${String(n)} ${String(kind)}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were created.` +
          (errs ? `\n${errs}` : "") +
          (input ? formatEuPoliticalAdsWarning(input.entityType, input.items) : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const summary = `Bulk create: ${result.successCount} succeeded, ${result.failureCount} failed`;
  const failures = result.results
    .filter((r) => !r.success)
    .map((r) => `  - Item ${r.index}: ${r.error}`)
    .join("\n");
  const failureDetails = failures ? `\n\nFailures:\n${failures}` : "";

  return [
    {
      type: "text" as const,
      text: `${summary}${failureDetails}\n\nTimestamp: ${result.timestamp}`,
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
    destructiveHint: false,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "bulk_create_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "cm360.bulk_create_entities.v1",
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
      label: "Create multiple placements",
      input: {
        profileId: "123456",
        entityType: "placement",
        items: [
          {
            name: "Homepage Banner 728x90",
            campaignId: "789012",
            siteId: "456789",
            compatibility: "DISPLAY",
            size: { width: 728, height: 90 },
          },
          {
            name: "Sidebar 300x250",
            campaignId: "789012",
            siteId: "456789",
            compatibility: "DISPLAY",
            size: { width: 300, height: 250 },
          },
        ],
      },
    },
  ],
  logic: bulkCreateEntitiesLogic,
  responseFormatter: bulkCreateEntitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
