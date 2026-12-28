// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertTikTokBulkCapacity,
  tiktokBulkBuckets,
  tiktokBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  BulkProjectedRowSchema,
  batchedEntityReader,
  buildReadChangedValues,
  formatProjectedRows,
  projectBulkRows,
  rowChangedValuesShape,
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
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { tiktokWriteOutcomeOptions } from "../../../services/tiktok/write-outcome.js";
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

const TOOL_NAME = "tiktok_adjust_bids";
const TOOL_TITLE = "TikTok Ad Group Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust ad group bid prices with safe read-modify-write.

Reads current bid prices, applies new values, and reports previous/new amounts (each applied row's
\`changed\`). Preview change reads them too and lists each change under \`projectedRows\`.
Bid prices are in the advertiser's account currency.

**Gotchas:**
- Only applies to ad groups with manual bidding (bid_price field).
- Ad groups using automated bidding strategies may ignore bid_price.
- Each read + write pair consumes rate limit tokens.
- Max 50 adjustments per call.`;

const MAX_ADJUSTMENTS = 50;

export const AdjustBidsInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    adjustments: z
      .array(
        z.object({
          adGroupId: z.string().min(1).describe("The ad group ID to adjust"),
          bidPrice: z.number().positive().describe("New bid price in the advertiser's currency"),
        })
      )
      .min(1)
      .max(MAX_ADJUSTMENTS)
      .describe("Bid adjustments to apply (max 50)"),
    reason: z.string().optional().describe("Optional reason for the bid adjustment"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bid adjustments, reads the ad groups (one GET, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-ad-group changes under `projectedRows`, without prompting for confirmation. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment on TikTok ad groups");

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
        outcome: bulkRowOutcomeSchema.describe(
          "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (the read or a check failed before the bid update was sent, or TikTok definitively rejected it) or `unknown` (the update may have been applied)."
        ),
      })
    ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, `bid_price` with its current and new value (`changed`; `[]` when the bid already has that value), or `error` when the ad group could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TikTok request stopped it (capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment results");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

/**
 * The write outcome (#422): a failure before the TikTok requests (capacity, a
 * declined or unanswerable confirmation) is a refusal with evidence; the batch's
 * own outcome follows from its rows (`bulkWriteOutcome`); a dry run states none.
 */
export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  if (input.dry_run === true) return runAdjustBids(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(tiktokWriteOutcomeOptions, (markDispatched) =>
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

  // The session decides which bucket the batch is projected against (its own
  // per-token key), so the dry run resolves it too: a dry run with no session
  // fails as the real call would.
  const session = resolveSessionServices(sdkContext);

  if (input.dry_run === true) {
    assertAccountScope(input.advertiserId, session.boundAdvertiserId, "advertiserId");
    const capacityErrors = tiktokBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.adjustments.length,
      tiktokBulkBuckets.adjustBids(session.tiktokService),
      "adjustments"
    );
    const read = batchedEntityReader({
      ids: input.adjustments.map((a) => a.adGroupId),
      size: MAX_ADJUSTMENTS,
      readChunk: (ids) => session.tiktokService.getEntitiesByIds("adGroup", ids, context),
      label: "Ad Group",
    });
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.adGroupId,
        invalid: bidErrors(a, i)[0]?.message,
        errorField: `adjustments.${i}.adGroupId`,
        read: async () =>
          buildReadChangedValues(await read(a.adGroupId), { bid_price: a.bidPrice }, ["bid_price"]),
      })),
      capacityErrors.length > 0
        ? "not read: the batch exceeds the rate limiter's capacity"
        : undefined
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
      timestamp: new Date().toISOString(),
      dryRun,
      projectedRows,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit within its queue budget
  // BEFORE the confirmation prompt and the first read/write.
  assertTikTokBulkCapacity(
    TOOL_NAME,
    input.adjustments.length,
    tiktokBulkBuckets.adjustBids(session.tiktokService)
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

  const { tiktokService, boundAdvertiserId } = session;
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  markDispatched();
  const result = await tiktokService.adjustBids(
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

function bidErrors(a: AdjustBidsInput["adjustments"][number], i: number): DryRunValidationError[] {
  if (Number.isFinite(a.bidPrice) && a.bidPrice > 0) return [];
  return [
    {
      code: "INVALID_BID_PRICE",
      message: `bidPrice must be a positive number — got ${String(a.bidPrice)}`,
      field: `adjustments.${i}.bidPrice`,
    },
  ];
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (positive,
 * finite bid prices) and projects the would-be effect — a bid adjustment over
 * N ad groups. TikTok has no native bid validate/preview, so both axes are
 * symbolic. Pure (no I/O): `foundErrors` carries what the capacity check and
 * the reads found.
 */
function buildAdjustBidsEffectDryRun(
  adjustments: AdjustBidsInput["adjustments"],
  foundErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...foundErrors,
    ...adjustments.flatMap(bidErrors),
  ];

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
    "tiktok_adjust_bids",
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
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "tiktok.adjust_bids.v1",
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
      label: "Single bid adjustment",
      input: {
        advertiserId: "1234567890",
        adjustments: [{ adGroupId: "1700123456789", bidPrice: 1.5 }],
      },
    },
    {
      label: "Multiple bid adjustments with reason",
      input: {
        advertiserId: "1234567890",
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
  // A failed read's platform error text is in $.projectedRows and $.dryRun.
  untrustedContent: {
    structuredPaths: ["$.results", "$.projectedRows", "$.dryRun", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
