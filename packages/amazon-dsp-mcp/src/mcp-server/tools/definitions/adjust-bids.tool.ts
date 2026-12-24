// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { WRITE_OUTCOME_VERSION, bulkWriteOutcome, refusedBeforeDispatch } from "@cesteral/shared";
import { withAmazonDspFailureOutcome } from "../../../services/amazon-dsp/write-outcome.js";
import { BulkWriteOutcomeField, RowOutcomeField } from "../utils/write-outcome-fields.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAmazonDspBulkCapacity,
  bulkCapacityDryRunError,
  withBulkCapacityError,
  READ_THEN_WRITE_PER_ITEM,
} from "../utils/bulk-capacity.js";
import { assertAccountScope } from "@cesteral/shared";
import { AccountIdSchema } from "../utils/account-id.js";
import { amazonDspEntityReader, skipReadReason } from "../utils/preview-read.js";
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

const TOOL_NAME = "amazon_dsp_adjust_bids";
const TOOL_TITLE = "Amazon DSP Line Item Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust line item (ad group) base bids with safe read-modify-write via the Amazon Ads Unified API.

For each line item: reads the ad group (\`POST /adsApi/v1/query/adGroups\`), then sets \`bid.baseBid\` to \`bidAmount\` (\`POST /adsApi/v1/update/adGroups\`, keeping \`bid.maxAverageBid\`), and reports previous/new amounts (each applied row's \`changed\`).
Preview change reads the ad groups too (one query) and lists each change under \`projectedRows\`.
Bids are in the advertiser's account currency.

**Gotchas:**
- \`baseBid\` is the lower bound bid for the ad group's ads; the ad group's \`optimization.bidStrategy\` decides how it is used.
- Each read + write pair consumes API quota.
- Max 50 adjustments per call.`;

export const AdjustBidsInputSchema = z
  .object({
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    accountId: AccountIdSchema,
    adjustments: z
      .array(
        z.object({
          lineItemId: z.string().min(1).describe("The line item (Unified ad group) ID to adjust"),
          bidAmount: z
            .number()
            .positive()
            .describe("New `bid.baseBid` in the advertiser's currency"),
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
        "When true, validates the bid adjustments, reads the ad groups (one query, no write) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-line-item changes under `projectedRows`, without prompting for confirmation. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment on Amazon DSP line items");

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    reason: z.string().optional(),
    results: z.array(
      z.object({
        lineItemId: z.string(),
        success: z.boolean(),
        outcome: RowOutcomeField,
        previousBid: z.number().optional(),
        newBid: z.number().optional(),
        ...rowChangedValuesShape,
        error: z.string().optional(),
      })
    ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, `bid.baseBid` with its current and new value (`changed`; `[]` when the bid already has that value), or `error` when the ad group could not be read."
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
    writeOutcome: BulkWriteOutcomeField,
  })
  .describe("Bid adjustment results");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

/**
 * The write outcome (#444): a failure or decline before the Amazon requests
 * (validation, capacity, the confirmation prompt, a mismatched account) is a
 * refusal with evidence; the batch's own outcome follows from its rows
 * (`bulkWriteOutcome`); a failure from `markDispatched` on is `unknown`. A dry
 * run states none.
 */
export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  return withAmazonDspFailureOutcome((markDispatched) =>
    runAdjustBids(input, context, sdkContext, markDispatched)
  );
}

async function runAdjustBids(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<AdjustBidsOutput> {
  // Effect-class write: no canonical entity snapshot. Capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
    assertAccountScope(input.profileId, boundProfileId, "profileId");
    const capacityError = bulkCapacityDryRunError(
      TOOL_NAME,
      input.adjustments.length,
      READ_THEN_WRITE_PER_ITEM,
      "adjustments"
    );
    const read = amazonDspEntityReader(
      amazonDspService,
      "lineItem",
      input.accountId,
      input.adjustments.map((a) => a.lineItemId),
      context
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.lineItemId,
        invalid: bidErrors(a, i)[0]?.message,
        errorField: `adjustments.${i}.lineItemId`,
        read: async () =>
          buildReadChangedValues(await read(a.lineItemId), { bid: { baseBid: a.bidAmount } }, [
            "bid.baseBid",
          ]),
      })),
      skipReadReason(capacityError)
    );
    const dryRun = withBulkCapacityError(
      buildAdjustBidsEffectDryRun(input.adjustments, readErrors),
      capacityError
    );
    return {
      confirmed: true,
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      reason: input.reason,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      projectedRows,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first read. Per item: 1 read (amazon_dsp:read) + 1 write
  // (amazon_dsp:write, 3 tokens), see AmazonDspService.adjustBids.
  assertAmazonDspBulkCapacity(TOOL_NAME, input.adjustments.length, READ_THEN_WRITE_PER_ITEM);

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "line item",
    summary: input.reason ?? "Applying bid.baseBid changes.",
    impactPreview: input.adjustments.map((a) => a.lineItemId),
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      reason: input.reason,
      results: [],
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.profileId, boundProfileId, "profileId");

  // The rows run from here; each row's read, then its update, is its own.
  markDispatched();
  const result = await amazonDspService.adjustBids(
    input.accountId,
    input.adjustments.map((a) => ({
      lineItemId: a.lineItemId,
      bidAmount: a.bidAmount,
    })),
    context
  );

  const successCount = result.results.filter((r) => r.success).length;

  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "line_item",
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
    reason: input.reason,
    results: result.results,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(result.results),
  };
}

function bidErrors(a: AdjustBidsInput["adjustments"][number], i: number): DryRunValidationError[] {
  if (Number.isFinite(a.bidAmount) && a.bidAmount > 0) return [];
  return [
    {
      code: "INVALID_BID_AMOUNT",
      message: `bidAmount must be a positive number — got ${String(a.bidAmount)}`,
      field: `adjustments.${i}.bidAmount`,
    },
  ];
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (positive,
 * finite bid amounts) and projects the would-be effect — a bid adjustment over
 * N line items. Amazon DSP has no native bid validate/preview, so both axes are
 * symbolic. Pure (no I/O): `readErrors` carries what the reads found.
 */
function buildAdjustBidsEffectDryRun(
  adjustments: AdjustBidsInput["adjustments"],
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [
    ...adjustments.flatMap(bidErrors),
    ...readErrors,
  ];

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: "line_item", requested: adjustments.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "amazon_dsp_adjust_bids",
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
          `Dry run: adjusting bids on ${n} line item(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bids were changed.` +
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
  ];

  if (result.reason) {
    lines.push(`Reason: ${result.reason}`);
  }

  lines.push("");

  for (const r of result.results) {
    if (r.success) {
      const prev = r.previousBid ?? "unknown";
      lines.push(`  ${r.lineItemId}: ${prev} -> ${r.newBid}`);
    } else {
      lines.push(`  ${r.lineItemId}: FAILED - ${r.error}`);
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
      platform: "amazon_dsp",
      contractPlatformSlug: "amazon_dsp",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "amazon_dsp.adjust_bids.v1",
      // States what the write did on every answer of a real write (#444).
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
        profileId: "1234567890",
        accountId: "5550001112223",
        adjustments: [{ lineItemId: "592345678901234", bidAmount: 1.5 }],
      },
    },
    {
      label: "Multiple bid adjustments with reason",
      input: {
        profileId: "1234567890",
        accountId: "5550001112223",
        adjustments: [
          { lineItemId: "592345678901234", bidAmount: 2.0 },
          { lineItemId: "592345678901235", bidAmount: 1.2 },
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
