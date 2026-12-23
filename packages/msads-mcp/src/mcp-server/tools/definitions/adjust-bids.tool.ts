// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { MsAdsEntityType } from "../utils/entity-mapping.js";
import {
  McpError,
  JsonRpcErrorCode,
  elicitBidChangeConfirmation,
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
  projectBulkRows,
  formatProjectedRows,
} from "@cesteral/shared";
import { withMsAdsWriteOutcome } from "../../../services/msads/write-outcome.js";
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
import { chunkedEntityReader } from "../utils/preview-read.js";
import { buildReadChanges } from "../../../services/msads/read-changes.js";

const TOOL_NAME = "msads_adjust_bids";
const TOOL_TITLE = "Adjust Microsoft Ads Bids";
const TOOL_DESCRIPTION = `Batch adjust bids for Microsoft Advertising keywords or ad groups.

Reads the entities first to confirm they exist, then sends a minimal Update carrying only
each entity's Id and bid field as a Bid object (\`{ "Amount": newBid }\`), so no other
field is touched. Keyword bids (\`Bid\`) need \`scope.adGroupId\`; ad group bids
(\`CpcBid\`, \`CpmBid\`, \`CpvBid\`) need \`scope.campaignId\` — the parent is sent
as the request-body AdGroupId / CampaignId. All entities in one call share that parent.

Each applied row lists the bid change (\`changed\`: previous and new). Preview change reads the
entities and lists the changes under \`projectedRows\`.`;

/** Entity types that carry a Bid-object field (`keyword.md` Bid; `adgroup.md` CpcBid/CpmBid/CpvBid). */
const BID_ENTITY_TYPES = ["keyword", "adGroup"] as const;

/** The scope key each entity type's Update needs as its request-body parent. */
const REQUIRED_SCOPE: Record<(typeof BID_ENTITY_TYPES)[number], "campaignId" | "adGroupId"> = {
  keyword: "adGroupId",
  adGroup: "campaignId",
};

/**
 * The bid fields of each entity type. `bidField` becomes a field name of the
 * update, so any other name (`Id` included) is refused.
 */
const BID_FIELDS: Record<(typeof BID_ENTITY_TYPES)[number], readonly string[]> = {
  keyword: ["Bid"],
  adGroup: ["CpcBid", "CpmBid", "CpvBid"],
};

export const AdjustBidsInputSchema = z
  .object({
    entityType: z.enum(BID_ENTITY_TYPES).describe("Entity type: 'keyword' or 'adGroup'"),
    scope: z
      .object({
        campaignId: z
          .string()
          .optional()
          .describe(
            "Required for adGroup: the campaign that owns the ad groups (read + request-body CampaignId)"
          ),
        adGroupId: z
          .string()
          .optional()
          .describe(
            "Required for keyword: the ad group that owns the keywords (read + request-body AdGroupId)"
          ),
      })
      .optional()
      .describe("Parent of the entities being adjusted, used for the read and the Update body"),
    adjustments: z
      .array(
        z.object({
          entityId: z.string().describe("Entity ID"),
          bidField: z
            .string()
            .describe("Bid field name: Bid (keyword); CpcBid, CpmBid or CpvBid (adGroup)"),
          newBid: z
            .number()
            .positive()
            .describe("New bid amount in account currency (sent as { Amount: newBid })"),
        })
      )
      .min(1)
      .describe("Array of bid adjustments"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bid adjustments, reads the entities (no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-entity bid changes under `projectedRows`, without prompting for confirmation. No bids are changed."
      ),
  })
  .describe("Parameters for adjusting bids");

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    results: z
      .array(
        z.object({
          entityId: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's write did: `applied` when Microsoft Ads' answer confirms it, `refused` when nothing was sent for it (the entity was not found on the read), otherwise `unknown` (an item listed in PartialErrors, a 2xx that does not confirm it)."
          ),
        })
      )
      .describe(
        "Per-adjustment outcome, in the order of `adjustments`. An applied row lists `<bidField>.Amount` under `changed` when it differs (previous from the read before the Update, left out when the read does not return the field)."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, the bid change (previous from a read, left out when the read does not return the field), or `error` when the bid is invalid or the entity could not be read."
      ),
    response: z
      .record(z.string(), z.any())
      .optional()
      .describe("Raw Microsoft Ads Update response (PartialErrors / BatchErrors)"),
    entityType: z.string(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No bids were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bids_adjusted` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `adjust_bids` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any request stopped it (validation, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment result");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  // Effect-class write: no canonical entity snapshot. Capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    const { msadsService } = resolveSessionServices(sdkContext);
    const params: Record<string, unknown> = {};
    if (input.scope?.campaignId) params.CampaignId = Number(input.scope.campaignId);
    if (input.scope?.adGroupId) params.AdGroupId = Number(input.scope.adGroupId);
    const read = chunkedEntityReader(
      msadsService,
      input.entityType as MsAdsEntityType,
      input.adjustments.map((a) => a.entityId),
      params,
      context
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.entityId,
        invalid: Number.isFinite(a.newBid) && a.newBid > 0 ? undefined : "invalid bid amount",
        errorField: `adjustments.${i}.entityId`,
        read: async () =>
          buildReadChanges(await read(a.entityId), { [a.bidField]: { Amount: a.newBid } }, [
            `${a.bidField}.Amount`,
          ]),
      })),
      validateScope(input).length > 0 ? "not read: the parent ID is missing" : undefined
    );
    const dryRun = buildAdjustBidsEffectDryRun(input, readErrors);
    return {
      confirmed: true,
      results: [],
      entityType: input.entityType,
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  return withMsAdsWriteOutcome(async (markDispatched) => {
    const scopeErrors = [...validateScope(input), ...validateBidFields(input)];
    if (scopeErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid bid adjustment: ${scopeErrors.map((e) => e.message).join("; ")}`
      );
    }

    const confirmed = await elicitBidChangeConfirmation({
      count: input.adjustments.length,
      entityLabel: input.entityType,
      summary: "Applying bid changes via read-modify-write.",
      impactPreview: input.adjustments.map((a) => a.entityId),
      sdkContext,
    });
    if (!confirmed) {
      return {
        confirmed: false,
        declineReason: "user_declined",
        results: [],
        entityType: input.entityType,
        totalRequested: 0,
        successCount: 0,
        failureCount: 0,
        timestamp: new Date().toISOString(),
        dispatchedCapability,
        writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
      };
    }

    const { msadsService } = resolveSessionServices(sdkContext);
    const queryParams: Record<string, unknown> = {};

    if (input.scope?.campaignId) {
      queryParams.CampaignId = Number(input.scope.campaignId);
    }
    if (input.scope?.adGroupId) {
      queryParams.AdGroupId = Number(input.scope.adGroupId);
    }

    // The service reads the entities first; a failure of that read is marked as
    // sent-nothing, so it reads as a refusal rather than a failed write.
    markDispatched();
    const { response, results } = await msadsService.adjustBids(
      input.entityType as MsAdsEntityType,
      input.adjustments,
      queryParams,
      context
    );

    // Microsoft Ads returns HTTP 200 even when bids are rejected (PartialErrors),
    // and entities missing on read are never sent. The service resolves both to a
    // per-adjustment outcome; report those instead of blanket success. The raw
    // Update response is kept as-is and `adjustmentResults` is added beside it —
    // its PartialErrors[].Index counts only the entities actually submitted, so it
    // cannot be read against `adjustments` on its own.
    const succeeded = results.filter((r) => r.success).length;
    const failed = results.length - succeeded;
    const rawResponse: Record<string, unknown> =
      response && typeof response === "object" ? (response as Record<string, unknown>) : {};

    const effect: EffectResult = {
      effectKind: "bids_adjusted",
      summary: {
        entity_label: input.entityType,
        requested: input.adjustments.length,
        succeeded,
        failed,
        partial_success: succeeded > 0 && failed > 0,
      },
    };

    return {
      confirmed: true,
      results: results.map((r) => ({
        entityId: r.entityId,
        success: r.success,
        ...(r.changed ? { changed: r.changed } : {}),
        ...(r.error ? { error: r.error } : {}),
        outcome: r.outcome,
      })),
      response: rawResponse,
      entityType: input.entityType,
      totalRequested: input.adjustments.length,
      successCount: succeeded,
      failureCount: failed,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(results),
    };
  });
}

/** The parent the Update body needs (`updatekeywords.md` AdGroupId, `updateadgroups.md` CampaignId). */
function validateScope(input: AdjustBidsInput): DryRunValidationError[] {
  const key = REQUIRED_SCOPE[input.entityType];
  const value = input.scope?.[key];
  if (typeof value === "string" && value.trim().length > 0) return [];
  return [
    {
      code: "MISSING_PARENT_ID",
      message: `scope.${key} is required for entityType '${input.entityType}' — Microsoft Ads needs it to read the entities and as the Update request-body ${key === "adGroupId" ? "AdGroupId" : "CampaignId"}`,
      field: `scope.${key}`,
    },
  ];
}

function validateBidFields(input: AdjustBidsInput): DryRunValidationError[] {
  const allowed = BID_FIELDS[input.entityType];
  return input.adjustments.flatMap((a, i) =>
    allowed.includes(a.bidField)
      ? []
      : [
          {
            code: "INVALID_BID_FIELD",
            message: `bidField for entityType '${input.entityType}' must be ${allowed.join(", ")}, got ${a.bidField}`,
            field: `adjustments.${i}.bidField`,
          },
        ]
  );
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (each `newBid`
 * is a positive number; the required parent scope is present) and projects the
 * would-be effect — a bid adjustment over N entities of `entityType`.
 * Microsoft Advertising has no native bid validate/preview wired here, so both
 * axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildAdjustBidsEffectDryRun(
  input: AdjustBidsInput,
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const { adjustments, entityType } = input;
  const validationErrors: DryRunValidationError[] = [
    ...validateScope(input),
    ...validateBidFields(input),
    ...readErrors,
  ];
  adjustments.forEach((a, i) => {
    if (!Number.isFinite(a.newBid) || a.newBid <= 0) {
      validationErrors.push({
        code: "INVALID_BID_AMOUNT",
        message: `newBid must be a positive number — got ${String(a.newBid)}`,
        field: `adjustments.${i}.newBid`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: entityType, requested: adjustments.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "msads_adjust_bids",
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function adjustBidsResponseFormatter(result: AdjustBidsOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? result.totalRequested;
    return [
      {
        type: "text" as const,
        text:
          `Dry run: adjusting bids on ${n} ${result.entityType}(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bids were changed.` +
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
        text: `Bid adjustments cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const failures = result.results.filter((r) => !r.success);
  const failureLines = failures.length
    ? `\n\nFailed:\n${failures.map((r) => `  ${r.entityId}: ${r.error ?? "unknown error"}`).join("\n")}`
    : "";
  return [
    {
      type: "text" as const,
      text: `Adjusted ${result.successCount}/${result.totalRequested} ${result.entityType} bids${failureLines}\n\nResults:\n${JSON.stringify(result.results, null, 2)}\n\nResponse:\n${JSON.stringify(result.response ?? {}, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const adjustBidsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: AdjustBidsInputSchema,
  outputSchema: AdjustBidsOutputSchema,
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
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.adjust_bids.v1",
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
      label: "Adjust keyword bids",
      input: {
        entityType: "keyword",
        scope: { adGroupId: "333" },
        adjustments: [
          { entityId: "111", bidField: "Bid", newBid: 1.5 },
          { entityId: "222", bidField: "Bid", newBid: 2.0 },
        ],
      },
    },
  ],
  logic: adjustBidsLogic,
  responseFormatter: adjustBidsResponseFormatter,
  // results[].error and response carry the raw Microsoft response (BatchErrors/PartialErrors text) and is printed in block 0. dryRun is symbolic over caller input (no read), so it is not declared.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.response", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
