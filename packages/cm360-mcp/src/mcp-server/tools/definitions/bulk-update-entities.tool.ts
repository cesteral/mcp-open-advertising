// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { Cm360ProfileIdSchema, cm360EntityIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
import { assertCM360BulkCapacity, cm360BulkCapacityDryRunError } from "../utils/bulk-capacity.js";
import {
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
  refusedBeforeDispatch,
  bulkWriteOutcome,
  withWriteFailureOutcome,
  BulkOperationResultWithOutcomeSchema,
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

const TOOL_NAME = "cm360_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update CM360 Entities";
const TOOL_DESCRIPTION = `Batch update multiple CM360 entities of the same type.

Items are partial updates (CM360 PATCH semantics): send only the fields to change in \`data\`; omitted fields keep their current values. CM360 has no batch endpoint: each item is one PATCH call, paced by the per-user rate limit (\`CM360_RATE_LIMIT_PER_MINUTE\`, default 5/min, shared by every profile of the authenticated user). A batch that cannot clear that limit within the 2-minute queue budget is refused before anything is sent, and the error carries \`itemsThatFit\` and \`retryAfterMs\`. At the default limit, 15 items fit when nothing else is queued. Preview change checks a batch against that limit before anything is sent. The schema accepts up to 50 items.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    items: z
      .array(
        z.object({
          entityId: cm360EntityIdSchema("Entity ID to update"),
          data: z
            .record(z.string(), z.any())
            .describe("Fields to change (PATCH semantics — omitted fields are preserved)"),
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
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) without prompting for confirmation or calling the CM360 API. No entities are updated."
      ),
  })
  .describe("Parameters for bulk entity update");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    successCount: z.number().describe("Number of items that succeeded"),
    failureCount: z.number().describe("Number of items that failed"),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.extend({
          entityId: z.string(),
        })
      )
      .describe("Per-item results"),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any CM360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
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
  // The write outcome (#422): a failure before the first CM360 write request
  // (validation, capacity, a declined or unanswerable confirmation) is a
  // refusal with evidence; the batch's own outcome follows from its rows
  // (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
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

  // The per-user rate-limit key comes from the session, so resolve it before
  // the capacity projection (dry-run and execute alike).
  const { cm360Service } = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(input, cm360Service.quotaUser);
    return {
      confirmed: true,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // One PATCH per item on `cm360:user:{quotaUser}`. Refuse a batch that cannot
  // clear the rate limit within the queue budget before prompting the user or
  // sending anything.
  assertCM360BulkCapacity(TOOL_NAME, "update", cm360Service.quotaUser, input.items.length);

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
    summary: "Applying partial field updates (PATCH) across multiple CM360 entities.",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityId),
    terminalItems,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  // Every check that refuses is behind us: from here the rows may send writes.
  markDispatched();
  const bulkResults = await cm360Service.bulkUpdateEntities(
    input.entityType as CM360EntityType,
    input.profileId,
    input.items,
    context
  );

  let updated = 0;
  let failed = 0;
  const results: BulkUpdateEntitiesOutput["results"] = bulkResults.map((r) => {
    if (r.success) {
      updated++;
      return {
        entityId: r.entityId,
        success: true,
        outcome: r.outcome,
        entity: r.entity as unknown as Record<string, any>,
      };
    }
    failed++;
    return { entityId: r.entityId, success: false, outcome: r.outcome, error: r.error };
  });

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.items.length,
      succeeded: updated,
      failed,
      partial_success: updated > 0 && failed > 0,
    },
  };

  return {
    confirmed: true,
    successCount: updated,
    failureCount: failed,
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
 * projects the would-be effect (an N-item update of one entity kind). CM360 has
 * no native bulk validate, so both axes are symbolic. Also projects the batch
 * against the rate limiter (read-only) so a batch the execute path would refuse
 * as `BULK_EXCEEDS_CAPACITY` fails here too. No I/O.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  quotaUser: string
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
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
  // Parity with the execute path's assertCM360BulkCapacity refusal.
  const capacityError = cm360BulkCapacityDryRunError(
    TOOL_NAME,
    "update",
    quotaUser,
    input.items.length,
    "items"
  );
  if (capacityError) validationErrors.push(capacityError);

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
  const summary = `Bulk update: ${result.successCount} succeeded, ${result.failureCount} failed`;
  const failures = result.results
    .filter((r) => !r.success)
    .map((r) => `  - ${r.entityId}: ${r.error}`)
    .join("\n");
  const failureDetails = failures ? `\n\nFailures:\n${failures}` : "";

  return [
    {
      type: "text" as const,
      text: `${summary}${failureDetails}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "cm360.bulk_update_entities.v1",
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
      label: "Update multiple campaign names",
      input: {
        profileId: "123456",
        entityType: "campaign",
        items: [
          {
            entityId: "111",
            data: { name: "Campaign A - Updated" },
          },
          {
            entityId: "222",
            data: { name: "Campaign B - Updated" },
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
