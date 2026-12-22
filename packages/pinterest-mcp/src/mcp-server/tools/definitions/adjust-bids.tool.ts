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
import {
  elicitBidChangeConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkRowOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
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

const TOOL_NAME = "pinterest_adjust_bids";
const TOOL_TITLE = "Pinterest Ad Group Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust ad group bid prices with safe read-modify-write.

Reads current bid prices, applies new values, and reports previous/new amounts.
Bid prices are in the advertiser's account currency (e.g. 1.5 = $1.50); the server converts them to Pinterest's integer \`bid_in_micro_currency\` (x 1,000,000).

**Gotchas:**
- Writes the ad group's \`bid_in_micro_currency\`; meaningful for manual bid strategies (\`bid_strategy_type\` MAX_BID / TARGET_AVG).
- Ad groups on AUTOMATIC_BID are bid by Pinterest and may ignore \`bid_in_micro_currency\`.
- Each read + write pair consumes rate limit tokens.
- Max 50 adjustments per call.

Each applied row also lists the written field under \`changed\` (micro-currency). Preview change reads each ad group and lists the changes under \`projectedRows\`.`;

export const AdjustBidsInputSchema = z
  .object({
    adAccountId: z.string().min(1).describe("Pinterest Advertiser ID"),
    adjustments: z
      .array(
        z.object({
          adGroupId: z.string().min(1).describe("The ad group ID to adjust"),
          bidPrice: z.number().positive().describe("New bid price in the advertiser's currency"),
        })
      )
      .min(1)
      .max(50)
      .describe("Bid adjustments to apply (max 50)"),
    reason: z.string().optional().describe("Optional reason for the bid adjustment"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bid adjustments, reads each ad group (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-ad-group bid changes under `projectedRows`, without prompting for confirmation or writing. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment on Pinterest ad groups");

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(
      z.object({
        adGroupId: z.string(),
        success: z.boolean(),
        previousBid: z.number().optional(),
        newBid: z.number().optional(),
        ...rowChangedValuesShape,
        error: z.string().optional(),
        outcome: bulkRowOutcomeSchema,
      })
    ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, the `bid_in_micro_currency` change (previous from a GET), or `error` when the bid is invalid or the ad group could not be read."
      ),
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
        "What the batch did: `applied` when every ad group's bid update applied, `refused` (with evidence) when a check before any Pinterest request stopped it (capacity, account scope, a declined confirmation), otherwise `unknown`: read each row's `outcome`. A row whose own read failed before its update was sent is `refused`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment results");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  if (input.dry_run === true) return runAdjustBids(input, context, sdkContext, () => 0);
  return withPinterestWriteOutcome((markDispatched) =>
    runAdjustBids(input, context, sdkContext, markDispatched)
  );
}

async function runAdjustBids(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<AdjustBidsOutput> {
  // Effect-class write: no canonical entity snapshot. Capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  // The capacity projection (dry run and execute) reads this session's own
  // limiter buckets, so the session is resolved first; with no session a dry
  // run fails as the real call would.
  const { pinterestService, boundAdAccountId } = resolveSessionServices(sdkContext);

  if (input.dry_run === true) {
    assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");
    const capacityErrors = pinterestBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.adjustments.length,
      pinterestBulkBuckets.adjustBids(pinterestService.quotaScope, input.adAccountId),
      "adjustments"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.adGroupId,
        invalid: Number.isFinite(a.bidPrice) && a.bidPrice > 0 ? undefined : "invalid bid amount",
        errorField: `adjustments.${i}.adGroupId`,
        read: async () => {
          const current = await pinterestService.getEntity(
            "adGroup",
            { adAccountId: input.adAccountId },
            a.adGroupId,
            context
          );
          return buildChangedValues(
            current,
            { bid_in_micro_currency: Math.round(a.bidPrice * 1_000_000) },
            ["bid_in_micro_currency"]
          );
        },
      })),
      capacityErrors.length ? "not read: the batch exceeds the rate limiter's capacity" : undefined
    );
    const dryRun = buildAdjustBidsEffectDryRun(input.adjustments, [
      ...capacityErrors,
      ...readErrors,
    ]);
    return {
      confirmed: true,
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Scope-check BEFORE the capacity check and the confirmation prompt, so a
  // user is never asked to confirm a call that then fails on an account
  // mismatch (fleet review 2026-09, pinterest #24).
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first read/write.
  assertPinterestBulkCapacity(
    TOOL_NAME,
    input.adjustments.length,
    pinterestBulkBuckets.adjustBids(pinterestService.quotaScope, input.adAccountId)
  );

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "ad group",
    summary: input.reason ?? "Applying bid_price changes.",
    impactPreview: input.adjustments.map((a) => a.adGroupId),
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  // The service reads each ad group before it updates it; a failed read is a
  // refused row (nothing was sent), a failed update is classified.
  markDispatched();
  const result = await pinterestService.adjustBids(
    { adAccountId: input.adAccountId },
    input.adjustments.map((a) => ({
      adGroupId: a.adGroupId,
      bidPrice: a.bidPrice,
    })),
    context
  );

  const successCount = result.results.filter((r) => r.success).length;

  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "ad_group",
      requested: input.adjustments.length,
      succeeded: successCount,
      failed: input.adjustments.length - successCount,
    },
  };

  return {
    confirmed: true,
    totalRequested: input.adjustments.length,
    successCount,
    failureCount: input.adjustments.length - successCount,
    results: result.results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(result.results),
  };
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (positive,
 * finite bid prices) and projects the would-be effect — a bid adjustment over
 * N ad groups. Pinterest has no native bid validate/preview, so both axes are
 * symbolic. Pure (no I/O).
 */
function buildAdjustBidsEffectDryRun(
  adjustments: AdjustBidsInput["adjustments"],
  capacityErrors: DryRunValidationError[] = []
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  adjustments.forEach((a, i) => {
    if (!Number.isFinite(a.bidPrice) || a.bidPrice <= 0) {
      validationErrors.push({
        code: "INVALID_BID_PRICE",
        message: `bidPrice must be a positive number — got ${String(a.bidPrice)}`,
        field: `adjustments.${i}.bidPrice`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: "ad_group", requested: adjustments.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "pinterest_adjust_bids",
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
          `Dry run: adjusting bids on ${n} ad group(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bids were changed.` +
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
  const lines: string[] = [
    `Bid adjustments: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`,
    "",
  ];

  for (const r of result.results) {
    if (r.success) {
      const prev = r.previousBid ?? "unknown";
      lines.push(`  ${r.adGroupId}: ${prev} -> ${r.newBid}`);
    } else {
      lines.push(`  ${r.adGroupId}: FAILED - ${r.error}`);
    }
  }

  lines.push("", `Timestamp: ${result.timestamp}`);

  return [{ type: "text" as const, text: lines.join("\n") }];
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
      platform: "pinterest",
      contractPlatformSlug: "pinterest",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "pinterest.adjust_bids.v1",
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
      label: "Single bid adjustment",
      input: {
        adAccountId: "1234567890",
        adjustments: [{ adGroupId: "1700123456789", bidPrice: 1.5 }],
      },
    },
    {
      label: "Multiple bid adjustments with reason",
      input: {
        adAccountId: "1234567890",
        adjustments: [
          { adGroupId: "1700111111111", bidPrice: 2.0 },
          { adGroupId: "1700222222222", bidPrice: 1.2 },
        ],
        reason: "Increase bids to improve delivery pacing",
      },
    },
  ],
  logic: adjustBidsLogic,
  responseFormatter: adjustBidsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
