// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { graphPayloadConflicts } from "../utils/graph-payload.js";
import { z } from "zod";
import { META_BULK_UPDATE_VALIDATE_ONLY } from "../utils/validation-only-controls.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMetaBulkCapacity,
  metaBulkBuckets,
  metaBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { getEntityTypeEnum } from "../utils/entity-mapping.js";
import {
  attachMetaWarnings,
  formatMetaWarnings,
  metaUpdateWarnings,
  metaWarningsOf,
} from "../utils/targeting-warnings.js";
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
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { metaWriteOutcomeOptions } from "../../../services/meta/write-outcome.js";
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

const TOOL_NAME = "meta_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update Meta Ads Entities";
const TOOL_DESCRIPTION = `Batch update multiple entities with individual data payloads.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Gotchas:**
- Max 50 items per call.
- Each update consumes 3x rate limit tokens.
- Per-item failure reporting (partial success possible).
- Items are executed with concurrency limit of 5.
- entityType is informational only (not used in API call).`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z
      .enum(getEntityTypeEnum())
      .optional()
      .describe("Type of entities being updated (informational only)"),
    items: z
      .array(
        z.object({
          entityId: z.string().describe("Entity ID to update"),
          data: z.record(z.string(), z.any()).describe("Fields to update"),
        })
      )
      .min(1)
      .max(50)
      .describe("Array of update items, each with entityId and data (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) without prompting for confirmation or calling the Meta API. No entities are updated."
      ),
  })
  .describe("Parameters for bulk entity updates");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z.array(
      BulkOperationResultWithOutcomeSchema.extend({
        entityId: z.string(),
      })
    ),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Graph request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

function targetConflicts(input: BulkUpdateEntitiesInput) {
  return input.items.flatMap((item, i) =>
    graphPayloadConflicts(item, item.data, `items.${i}.data`)
  );
}

/**
 * The write outcome (#422): a failure before the Graph requests (validation,
 * capacity, a declined or unanswerable confirmation) is a refusal with
 * evidence; the batch's own outcome follows from its rows (`bulkWriteOutcome`);
 * a dry run states none.
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  if (input.dry_run === true) return runBulkUpdateEntities(input, _context, sdkContext, () => 0);
  return withWriteFailureOutcome(metaWriteOutcomeOptions, (markDispatched) =>
    runBulkUpdateEntities(input, _context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateEntities(
  input: BulkUpdateEntitiesInput,
  _context: RequestContext,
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
  const { metaService } = resolveSessionServices(sdkContext);

  // targeting warnings (#229) per item: response text only, never
  // structured content. From the input; no read on any path.
  const targetingWarnings = input.items.flatMap((item, i) =>
    metaUpdateWarnings(item.data, `items.${i}.data`)
  );

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(
      input,
      metaBulkCapacityDryRunErrors(
        TOOL_NAME,
        input.items.length,
        metaBulkBuckets.bulkUpdate(metaService.quotaScope),
        "items"
      )
    );
    return attachMetaWarnings(
      {
        confirmed: true,
        results: [],
        successCount: 0,
        failureCount: 0,
        timestamp: new Date().toISOString(),
        dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
        dispatchedCapability,
      },
      targetingWarnings
    );
  }

  assertNoTargetConflicts(targetConflicts(input));

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first write.
  assertMetaBulkCapacity(
    TOOL_NAME,
    input.items.length,
    metaBulkBuckets.bulkUpdate(metaService.quotaScope)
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
    entityLabel: input.entityType ?? "entity",
    summary: "Applying field updates across multiple Meta Ads entities.",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityId),
    terminalItems,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      results: [],
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  markDispatched();
  const result = await metaService.bulkUpdateEntities(input.items, _context);

  const successCount = result.results.filter((r) => r.success).length;
  const failureCount = result.results.length - successCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType ?? "entity",
      requested: input.items.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
    },
  };

  return attachMetaWarnings(
    {
      confirmed: true,
      results: result.results,
      successCount,
      failureCount,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(result.results),
    },
    targetingWarnings
  );
}

/**
 * Symbolic effect dry-run for `bulk_update_entities`. Validates the batch (every
 * item must target a non-empty entityId and carry a non-empty data payload —
 * Zod admits empty strings/objects here) and projects the would-be effect (an
 * N-item update of one entity kind). There is no native bulk validate, so both
 * axes are symbolic. Pure (no I/O).
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  capacityErrors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  input.items.forEach((item, i) => {
    if (!item.entityId || item.entityId.trim().length === 0) {
      validationErrors.push({
        code: "INVALID_ENTITY_ID",
        message: `items[${i}].entityId must be a non-empty entity id`,
        field: `items.${i}.entityId`,
      });
    }
    if (!item.data || typeof item.data !== "object" || Object.keys(item.data).length === 0) {
      validationErrors.push({
        code: "EMPTY_UPDATE",
        message: `items[${i}].data must contain at least one field to update`,
        field: `items.${i}.data`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType ?? "entity", requested: input.items.length },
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
          formatMetaWarnings(metaWarningsOf(result)) +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Bulk update cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text:
        `Bulk update: ${result.successCount} succeeded, ${result.failureCount} failed\n\n${JSON.stringify(result.results, null, 2)}` +
        formatMetaWarnings(metaWarningsOf(result)) +
        `\n\nTimestamp: ${result.timestamp}`,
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
      // Meta's `execution_options: ["validate_only"]` passes through in the Graph body:
      // governance refuses a call that turns it on (owner ruling, 5 Dec 2026).
      validationOnlyControls: META_BULK_UPDATE_VALIDATE_ONLY,
      platform: "meta_ads",
      contractPlatformSlug: "meta",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "meta.bulk_update_entities.v1",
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
      label: "Update budgets for multiple ad sets",
      input: {
        entityType: "adSet",
        items: [
          {
            entityId: "23456789012345",
            data: { daily_budget: 7500 },
          },
          {
            entityId: "23456789012346",
            data: { daily_budget: 5000 },
          },
        ],
      },
    },
  ],
  logic: bulkUpdateEntitiesLogic,
  responseFormatter: bulkUpdateEntitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
