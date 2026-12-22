// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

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
import {
  elicitBulkStatusChangeConfirmation,
  isTerminalStatusValue,
  terminalStatusValuesFor,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  buildWrittenValues,
  projectBulkRows,
  formatProjectedRows,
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
const TOOL_NAME = "linkedin_bulk_update_status";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Update LinkedIn Ads Entity Status";
const EFFECT_KIND = "entity_statuses_updated";
const TOOL_DESCRIPTION = `Batch update status for multiple LinkedIn Ads entities.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Valid statuses:** ACTIVE, PAUSED, DRAFT, ARCHIVED, CANCELED

**Gotchas:**
- Every entity must belong to the one ad account named by \`adAccountUrn\` (required for every type except adAccount).
- For creatives the status is sent as \`intendedStatus\`, LinkedIn's field for it.
- ARCHIVED is reversible: set ACTIVE or PAUSED again.
- Max 50 entities per call.
- Each update consumes 3x rate limit tokens (write operation).
- Each applied row lists the status it sent (\`changed\`). Preview change reads each entity and lists the change with its previous value under \`projectedRows\`.`;

export const BulkUpdateStatusInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to update"),
    entityUrns: z.array(z.string()).min(1).max(50).describe("Entity URNs to update (max 50)"),
    adAccountUrn: adAccountUrnSchema,
    status: z.enum(["ACTIVE", "PAUSED", "DRAFT", "ARCHIVED", "CANCELED"]).describe("Target status"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the batch, reads each entity (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk status change) and the per-entity changes under `projectedRows`, without prompting for confirmation or writing. No statuses are changed."
      ),
  })
  .superRefine(refineAdAccountUrn)
  .describe("Parameters for bulk status update");

export const BulkUpdateStatusOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        z.object({
          entityUrn: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (shown not to have happened) or `unknown` (a timeout, a lost reply, a 5xx, an unrecognized 4xx). Treat `unknown` as possibly applied."
          ),
        })
      )
      .describe(
        "Per-entity results. An applied row lists the status field it sent under `changed` (`intendedStatus` for a creative, else `status`; `new` as sent; no `previous`, because the entity is not read before the write: a dry run shows it); a failed or unconfirmed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per entity, the status change (`[]` when it already has the target value), or `error` when its URN is invalid or it could not be read."
      ),
    successCount: z.number(),
    failureCount: z.number(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No statuses were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entity_statuses_updated` + scalar batch audit summary incl. target_status). Present on a confirmed execute. A bulk status change is governed as a single batch effect — it carries no per-entity canonical snapshot."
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
  .describe("Bulk status update result");

type BulkUpdateStatusInput = z.infer<typeof BulkUpdateStatusInputSchema>;
type BulkUpdateStatusOutput = z.infer<typeof BulkUpdateStatusOutputSchema>;

/**
 * The write outcome (#422, #444): a failure or decline before the LinkedIn
 * requests is a refusal with evidence; a failure of a request is classified by
 * what LinkedIn answered (`linkedinWriteOutcomeOptions`); a dry run states none.
 */
export async function bulkUpdateStatusLogic(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkUpdateStatusOutput> {
  if (input.dry_run === true) return runBulkUpdateStatus(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
    runBulkUpdateStatus(input, context, sdkContext, markDispatched)
  );
}

async function runBulkUpdateStatus(
  input: BulkUpdateStatusInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BulkUpdateStatusOutput> {
  // Effect-class write: a bulk batch of N status changes is governed as a single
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
      input.entityUrns.length,
      ONE_WRITE_PER_ITEM,
      "entityUrns"
    );
    const target = statusPatch(input);
    const { projectedRows, readErrors } = await projectBulkRows(
      input.entityUrns.map((urn, i) => ({
        entityId: urn,
        invalid: urn.trim() ? undefined : `entityUrns[${i}] must be a non-empty entity URN`,
        errorField: `entityUrns.${i}`,
        read: async () => {
          const current = await linkedInService.getEntity(
            input.entityType as LinkedInEntityType,
            urn,
            input.adAccountUrn,
            context
          );
          return buildChangedValues(current, target, Object.keys(target));
        },
      })),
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
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first write. One 3-token linkedin:default PATCH per item.
  assertLinkedInBulkCapacity(TOOL_NAME, input.entityUrns.length, ONE_WRITE_PER_ITEM);

  const confirmed = await elicitBulkStatusChangeConfirmation({
    count: input.entityUrns.length,
    entityLabel: input.entityType,
    targetStatus: input.status,
    // A terminal target is confirmed as irreversible: refused with no channel.
    irreversible: isTerminalStatusValue(TERMINAL_STATUS_VALUES, input.status),
    impactPreview: input.entityUrns,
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
  const result = await linkedInService.bulkUpdateStatus(
    input.entityType as LinkedInEntityType,
    input.entityUrns,
    input.adAccountUrn,
    input.status,
    context
  );

  const successCount = result.results.filter((r) => r.success).length;
  const failureCount = result.results.length - successCount;

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityUrns.length,
      succeeded: successCount,
      failed: failureCount,
      partial_success: successCount > 0 && failureCount > 0,
      target_status: input.status,
    },
  };

  return {
    confirmed: true,
    // A row reports the status field it sent (#514): LinkedIn answers without
    // the entity.
    results: result.results.map((r) => ({
      ...r,
      ...(r.success && r.outcome === "applied"
        ? buildWrittenValues(statusPatch(input), Object.keys(statusPatch(input)))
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

/** The field a status change sends: a creative's is `intendedStatus`. */
function statusPatch(input: BulkUpdateStatusInput): Record<string, string> {
  return input.entityType === "creative"
    ? { intendedStatus: input.status }
    : { status: input.status };
}

/**
 * Symbolic effect dry-run for `bulk_update_status`. Validates the batch (every
 * entity URN must be non-empty) and projects the would-be effect (an N-entity
 * status change to one target status). LinkedIn has no native bulk validate, so
 * both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildBulkEffectDryRun(
  input: BulkUpdateStatusInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...readErrors];
  input.entityUrns.forEach((urn, i) => {
    if (!urn || urn.trim().length === 0) {
      validationErrors.push({
        code: "INVALID_ENTITY_URN",
        message: `entityUrns[${i}] must be a non-empty entity URN`,
        field: `entityUrns.${i}`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.entityUrns.length,
      target_status: input.status,
    },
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

export function bulkUpdateStatusResponseFormatter(
  result: BulkUpdateStatusOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    const status = result.dryRun.expectedEffect?.summary.target_status ?? "?";
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk status change of ${String(n)} entity(s) to ${String(status)} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No statuses were changed.` +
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
        text: `Bulk status update cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk status update: ${result.successCount} succeeded, ${result.failureCount} failed\n\n${JSON.stringify(result.results, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const bulkUpdateStatusTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkUpdateStatusInputSchema,
  outputSchema: BulkUpdateStatusOutputSchema,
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
      contractToolSlug: "bulk_update_status",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "linkedin_ads.bulk_update_status.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Pause multiple campaigns",
      input: {
        entityType: "campaign",
        entityUrns: ["urn:li:sponsoredCampaign:111111111", "urn:li:sponsoredCampaign:222222222"],
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
        status: "PAUSED",
      },
    },
  ],
  logic: bulkUpdateStatusLogic,
  responseFormatter: bulkUpdateStatusResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
