// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { urnConflicts } from "../utils/payload-targets.js";
import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertLinkedInBulkCapacity,
  bulkCapacityDryRunError,
  withBulkCapacityError,
  ONE_WRITE_PER_ITEM,
} from "../utils/bulk-capacity.js";
import { getEntityTypeEnum, type LinkedInEntityType } from "../utils/entity-mapping.js";
import { adAccountUrnSchema, refineAdAccountUrn } from "../utils/ad-account-param.js";
import { creativeStatusFieldError } from "../utils/dry-run.js";
import {
  McpError,
  JsonRpcErrorCode,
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
  withWriteFailureOutcome,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  buildWrittenValues,
  payloadFieldPaths,
  projectBulkRows,
  formatProjectedRows,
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

import { linkedinWriteOutcomeOptions } from "../../../services/linkedin/write-outcome.js";
const TOOL_NAME = "linkedin_bulk_update_entities";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update LinkedIn Ads Entities";
const TOOL_DESCRIPTION = `Batch update multiple LinkedIn Ads entities with arbitrary data.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Each item must include \`entityUrn\` and \`data\` to update.
Updates are applied individually with concurrency (max 5 concurrent).

**Gotchas:**
- Every item must belong to the one ad account named by \`adAccountUrn\` (required for every type except adAccount).
- A creative's status field is \`intendedStatus\`; \`status\` is refused for creatives.
- Max 50 items per call.
- Partial failures are allowed — check results for individual errors.
- Each applied row lists what it sent (\`changed\`: field and new value). Preview change reads each entity and lists the changes with previous values under \`projectedRows\`.`;

const EFFECT_KIND = "entities_updated";

export const BulkUpdateEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    adAccountUrn: adAccountUrnSchema,
    items: z
      .array(
        z.object({
          entityUrn: z.string().describe("Entity URN to update"),
          data: z.record(z.string(), z.any()).describe("Fields to update"),
        })
      )
      .min(1)
      .max(50)
      .describe("Update items (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk update) and the per-item changes under `projectedRows`, without prompting for confirmation or writing. No entities are updated."
      ),
  })
  .superRefine(refineAdAccountUrn)
  .describe("Parameters for bulk entity updates");

export const BulkUpdateEntitiesOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        BulkOperationResultWithOutcomeSchema.omit({ entity: true }).extend({
          entityUrn: z.string(),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-item results. An applied row lists each field it sent under `changed` (dot paths of `data`, `new` as sent: LinkedIn answers an update without the entity; no `previous`, because the entity is not read before the write: a dry run shows it); a failed or unconfirmed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per item, the sent fields that would change (`changed`, previous from a GET, new from `data`), or `error` when the item is invalid or could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any LinkedIn request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk update result");

type BulkUpdateEntitiesInput = z.infer<typeof BulkUpdateEntitiesInputSchema>;
type BulkUpdateEntitiesOutput = z.infer<typeof BulkUpdateEntitiesOutputSchema>;

function targetConflicts(input: BulkUpdateEntitiesInput) {
  return input.items.flatMap((item, i) =>
    urnConflicts({ ...input, entityUrn: item.entityUrn }, item.data, `items.${i}.data`)
  );
}

/**
 * The write outcome (#422, #444): a failure or decline before the LinkedIn
 * requests is a refusal with evidence; a failure of a request is classified by
 * what LinkedIn answered (`linkedinWriteOutcomeOptions`); a dry run states none.
 */
export async function bulkUpdateEntitiesLogic(
  input: BulkUpdateEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateEntitiesOutput> {
  if (input.dry_run === true) return runBulkUpdateEntities(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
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

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // confirmation prompt, no API call.
  if (input.dry_run === true) {
    const { linkedInService } = resolveSessionServices(sdkContext);
    const capacityError = bulkCapacityDryRunError(
      TOOL_NAME,
      input.items.length,
      ONE_WRITE_PER_ITEM,
      "items"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.items.map((item, i) => {
        const errors = itemErrors(input.entityType, item, i);
        return {
          entityId: item.entityUrn,
          invalid: errors.length ? errors.map((e) => e.message).join("; ") : undefined,
          errorField: `items.${i}.entityUrn`,
          read: async () => {
            const current = await linkedInService.getEntity(
              input.entityType as LinkedInEntityType,
              item.entityUrn,
              input.adAccountUrn,
              context
            );
            return buildChangedValues(current, item.data, payloadFieldPaths(item.data));
          },
        };
      }),
      capacityError ? "not read: the batch exceeds the rate limiter's capacity" : undefined
    );
    const dryRun = withBulkCapacityError(buildBulkEffectDryRun(input, readErrors), capacityError);
    return {
      confirmed: true,
      results: [],
      successCount: 0,
      failureCount: 0,
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first write. One 3-token linkedin:default PATCH per item.
  assertLinkedInBulkCapacity(TOOL_NAME, input.items.length, ONE_WRITE_PER_ITEM);

  // A payload the dry-run reports as failing must not execute either.
  const creativeStatusError = input.items
    .map((item, i) =>
      creativeStatusFieldError(input.entityType, item.data ?? {}, `items.${i}.data.status`)
    )
    .find((e) => e !== undefined);
  if (creativeStatusError) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `${creativeStatusError.message} (${creativeStatusError.field})`
    );
  }

  const payloads = input.items.map((it) => it.data ?? {});
  // An item that sets a terminal status (registry.json `terminalStatusValues`)
  // turns the one prompt into an irreversible confirmation for the whole batch,
  // listing those items; it is refused when the client cannot answer.
  const terminalItems = findTerminalTransitions(
    TERMINAL_STATUS_VALUES,
    input.items.map((it) => ({ id: it.entityUrn, payload: it.data ?? {} }))
  );
  const confirmed = await elicitBulkMutationConfirmation({
    count: input.items.length,
    entityLabel: input.entityType,
    summary: "Applying field updates across multiple LinkedIn Ads entities.",
    hasSensitiveFieldChange: hasSensitiveBulkField(payloads),
    impactPreview: input.items.map((it) => it.entityUrn),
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

  const { linkedInService } = resolveSessionServices(sdkContext);

  markDispatched();
  const result = await linkedInService.bulkUpdateEntities(
    input.entityType as LinkedInEntityType,
    input.adAccountUrn,
    input.items,
    context
  );

  const successCount = result.results.filter((r) => r.success).length;
  const failureCount = result.results.length - successCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.items.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
    },
  };

  return {
    confirmed: true,
    // A row reports the fields it sent, not the entity (#514). LinkedIn's
    // answer carries none, so `new` is the value in the accepted request.
    results: result.results.map((r, i) => ({
      ...r,
      ...(r.success && r.outcome === "applied"
        ? buildWrittenValues(input.items[i]!.data, payloadFieldPaths(input.items[i]!.data))
        : {}),
    })),
    successCount,
    failureCount,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(result.results),
  };
}

/** What is structurally wrong with one item; such an item is not read. */
function itemErrors(
  entityType: string,
  item: BulkUpdateEntitiesInput["items"][number],
  i: number
): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];
  const creativeStatusError = creativeStatusFieldError(
    entityType,
    item.data ?? {},
    `items.${i}.data.status`
  );
  if (creativeStatusError) errors.push(creativeStatusError);
  if (!item.entityUrn || item.entityUrn.trim().length === 0) {
    errors.push({
      code: "INVALID_ENTITY_URN",
      message: `items[${i}].entityUrn must be a non-empty entity URN`,
      field: `items.${i}.entityUrn`,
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
 * item must target a non-empty entityUrn and carry a non-empty data payload) and
 * projects the would-be effect (an N-item update of one entity kind). LinkedIn
 * has no native bulk validate, so both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateEntitiesInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...readErrors,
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
        text: `Bulk update cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk update: ${result.successCount} succeeded, ${result.failureCount} failed\n\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "bulk_update_entities",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "linkedin_ads.bulk_update_entities.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Update daily budgets for multiple campaigns",
      input: {
        entityType: "campaign",
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
        items: [
          {
            entityUrn: "urn:li:sponsoredCampaign:111111111",
            data: { dailyBudget: { amount: "75.00", currencyCode: "USD" } },
          },
          {
            entityUrn: "urn:li:sponsoredCampaign:222222222",
            data: { dailyBudget: { amount: "100.00", currencyCode: "USD" } },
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
