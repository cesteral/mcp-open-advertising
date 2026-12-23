// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertMetaBulkCapacity,
  metaBulkBuckets,
  metaBulkCapacityDryRunErrors,
} from "../utils/bulk-capacity.js";
import { readMetaChanges } from "../utils/preview-read.js";
import {
  BulkProjectedRowSchema,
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
  bulkRowOutcomeOfFailure,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import type { BulkRowOutcome, ChangedValue } from "@cesteral/shared";
import {
  metaRowFailureOutcome,
  metaWriteOutcomeOptions,
} from "../../../services/meta/write-outcome.js";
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

const TOOL_NAME = "meta_adjust_bids";
const TOOL_TITLE = "Meta Ads Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust ad set bid amounts with safe read-modify-write.

Reads current bids, applies new values, and reports previous/new amounts (each applied row's
\`changed\`). Preview change reads them too and lists each change under \`projectedRows\`:
one read per ad set, on the same rate limit as the update, so a large batch can need a pause before it
is applied.
Amounts are in cents (100 = $1.00 USD).

**Gotchas:**
- Only applies to ad sets with manual bidding (bid_amount field).
- Ad sets using auto-bidding strategies (e.g., LOWEST_COST_WITHOUT_CAP) may ignore bid_amount.
- A warning is included in results for ad sets that appear to use auto-bidding.
- Budget values are in cents (100 = $1.00 USD).
- Each read + write pair consumes 4x rate limit tokens total.
- Max 50 adjustments per call.`;

// ─── Auto-bidding strategies that ignore bid_amount ──────────────────
const AUTO_BID_STRATEGIES = new Set(["LOWEST_COST_WITHOUT_CAP", "LOWEST_COST_WITH_MIN_ROAS"]);

// ─── Input Schema ───────────────────────────────────────────────────

export const AdjustBidsInputSchema = z
  .object({
    adjustments: z
      .array(
        z.object({
          adSetId: z.string().min(1).describe("The ad set ID to adjust"),
          bidAmount: z.number().int().min(1).describe("New bid amount in cents (100 = $1.00 USD)"),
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
        "When true, validates the bid adjustments, reads each ad set (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-ad-set changes under `projectedRows`, without prompting for confirmation or writing. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment on Meta ad sets");

// ─── Output Schema ──────────────────────────────────────────────────

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(
      z.object({
        adSetId: z.string(),
        success: z.boolean(),
        adSetName: z.string().optional(),
        previousBidAmount: z.number().optional(),
        newBidAmount: z.number().optional(),
        ...rowChangedValuesShape,
        warning: z.string().optional(),
        error: z.string().optional(),
        outcome: bulkRowOutcomeSchema.describe(
          "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (the read or a check failed before the bid update was sent, or Graph definitively rejected it) or `unknown` (the update may have been applied)."
        ),
      })
    ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, `bid_amount` with its current and new value (`changed`; `[]` when the bid already has that value, no `previous` when Meta returns no bid), or `error` when the ad set could not be read."
      ),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No bids were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bids_adjusted` + scalar audit summary). Present on a confirmed execute. Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `adjust_bids` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Graph request stopped it (capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment results");

// ─── Types ──────────────────────────────────────────────────────────

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

interface AdjustBidsResult {
  adSetId: string;
  success: boolean;
  adSetName?: string;
  previousBidAmount?: number;
  newBidAmount?: number;
  changed?: ChangedValue[];
  warning?: string;
  error?: string;
  outcome: BulkRowOutcome;
}

// ─── Logic ──────────────────────────────────────────────────────────

/**
 * The write outcome (#422): a failure before the Graph requests (capacity, a
 * declined or unanswerable confirmation) is a refusal with evidence; the batch's
 * own outcome follows from its rows (`bulkWriteOutcome`); a dry run states none.
 */
export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  if (input.dry_run === true) return runAdjustBids(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(metaWriteOutcomeOptions, (markDispatched) =>
    runAdjustBids(input, context, sdkContext, markDispatched)
  );
}

async function runAdjustBids(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<AdjustBidsOutput> {
  // Effect-class write: no canonical entity snapshot. The capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  // The capacity projection (dry run and execute) reads this session's own
  // limiter buckets, so the session is resolved first; with no session a dry
  // run fails as the real call would.
  const { metaService } = resolveSessionServices(sdkContext);

  // Symbolic dry-run: validate the batch and project the would-be effect
  // (a bid-adjustment over N ad sets), with each current bid from a read. No
  // write, no confirmation prompt.
  if (input.dry_run === true) {
    const capacityErrors = metaBulkCapacityDryRunErrors(
      TOOL_NAME,
      input.adjustments.length,
      metaBulkBuckets.adjustBids(metaService.quotaScope),
      "adjustments"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.adSetId,
        invalid: bidErrors(a, i)[0]?.message,
        errorField: `adjustments.${i}.adSetId`,
        read: () =>
          readMetaChanges(metaService, "adSet", a.adSetId, { bid_amount: a.bidAmount }, context),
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
  assertMetaBulkCapacity(
    TOOL_NAME,
    input.adjustments.length,
    metaBulkBuckets.adjustBids(metaService.quotaScope)
  );

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "ad set",
    summary: input.reason ?? "Applying bid amount changes (manual-bid ad sets only).",
    impactPreview: input.adjustments.map((a) => a.adSetId),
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

  markDispatched();
  const results: AdjustBidsResult[] = [];

  // Process adjustments sequentially to respect rate limits
  for (const adjustment of input.adjustments) {
    // Set just before the bid update leaves: a failure of the read before it
    // sent nothing, so that row is refused; from the update on it is classified.
    let updateSent = false;
    try {
      // Step 1: Read current ad set state
      const entity = await metaService.getEntity(
        "adSet",
        adjustment.adSetId,
        ["id", "name", "bid_amount", "bid_strategy"],
        context
      );

      const adSetName = entity.name;
      const previousBidAmount = entity.bid_amount != null ? entity.bid_amount : undefined;
      const bidStrategy = entity.bid_strategy;

      // Step 2: Check for auto-bidding strategies
      let warning: string | undefined;
      if (bidStrategy && AUTO_BID_STRATEGIES.has(bidStrategy)) {
        warning = `Ad set uses auto-bidding strategy "${bidStrategy}"; bid_amount may be ignored.`;
      }

      // Step 3: Update bid amount
      updateSent = true;
      await metaService.updateEntity(
        adjustment.adSetId,
        { bid_amount: adjustment.bidAmount },
        context
      );

      results.push({
        adSetId: adjustment.adSetId,
        success: true,
        outcome: "applied",
        adSetName,
        previousBidAmount,
        newBidAmount: adjustment.bidAmount,
        ...buildReadChangedValues(
          { bid_amount: previousBidAmount },
          { bid_amount: adjustment.bidAmount },
          ["bid_amount"]
        ),
        warning,
      });
    } catch (error) {
      results.push({
        adSetId: adjustment.adSetId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
        outcome: updateSent
          ? metaRowFailureOutcome(error)
          : bulkRowOutcomeOfFailure(error, { dispatched: false }),
      });
    }
  }

  const totalSucceeded = results.filter((r) => r.success).length;

  // Effect identity: scalar-only audit summary (counts), never raw bid values
  // beyond what the per-result list already reports.
  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "ad_set",
      requested: input.adjustments.length,
      succeeded: totalSucceeded,
      failed: input.adjustments.length - totalSucceeded,
    },
  };

  return {
    confirmed: true,
    totalRequested: input.adjustments.length,
    successCount: totalSucceeded,
    failureCount: input.adjustments.length - totalSucceeded,
    results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

function bidErrors(a: AdjustBidsInput["adjustments"][number], i: number): DryRunValidationError[] {
  if (Number.isInteger(a.bidAmount) && a.bidAmount >= 1) return [];
  return [
    {
      code: "INVALID_BID_AMOUNT",
      message: `bidAmount must be a positive integer (cents) — got ${String(a.bidAmount)}`,
      field: `adjustments.${i}.bidAmount`,
    },
  ];
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (positive
 * bid amounts, batch size) and projects the would-be effect — a bid adjustment
 * over N ad sets. Meta has no native validate/preview for bids, so both axes
 * are symbolic. Pure (no I/O): `foundErrors` carries what the capacity check
 * and the reads found.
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
    summary: { entity_label: "ad_set", requested: adjustments.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "meta_adjust_bids",
    { requiresValidation: true, requiresSimulation: true }
  );
}

// ─── Response Formatter ─────────────────────────────────────────────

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
          `Dry run: adjusting bids on ${n} ad set(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bids were changed.` +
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
  const lines: string[] = [];

  lines.push(
    `Bid adjustments: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`
  );
  lines.push("");

  for (const r of result.results) {
    if (r.success) {
      const name = r.adSetName ? ` (${r.adSetName})` : "";
      const prev = r.previousBidAmount ?? "unknown";
      lines.push(`  ${r.adSetId}${name}: ${prev} -> ${r.newBidAmount} cents`);
      if (r.warning) {
        lines.push(`    WARNING: ${r.warning}`);
      }
    } else {
      lines.push(`  ${r.adSetId}: FAILED - ${r.error}`);
    }
  }

  lines.push("");
  lines.push("Amounts in cents (100 = $1.00 USD)");
  lines.push(`Timestamp: ${result.timestamp}`);

  return [
    {
      type: "text" as const,
      text: lines.join("\n"),
    },
  ];
}

// ─── Tool Definition ────────────────────────────────────────────────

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
      platform: "meta_ads",
      contractPlatformSlug: "meta",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      // Effect-class: a bid mutation with no canonical entity snapshot. Entity
      // IDs are nested in `adjustments[]`, not top-level args.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "meta.adjust_bids.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. Meta has no
      // native bid validate/preview, so both axes are symbolic (honest true).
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
        adjustments: [{ adSetId: "23851234567890", bidAmount: 500 }],
      },
    },
    {
      label: "Multiple bid adjustments with reason",
      input: {
        adjustments: [
          { adSetId: "23851111", bidAmount: 350 },
          { adSetId: "23852222", bidAmount: 750 },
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
