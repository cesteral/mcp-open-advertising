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
import {
  elicitBidChangeConfirmation,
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
  BulkRowOutcome,
  ChangedValue,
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
const TOOL_NAME = "linkedin_adjust_bids";
const TOOL_TITLE = "LinkedIn Ads Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust campaign bid amounts.

Updates the \`unitCost\` (bid) for each campaign via PATCH.

**bid structure:** \`{ "amount": "10.00", "currencyCode": "USD" }\`

**Gotchas:**
- Every campaign must belong to the one ad account named by \`adAccountUrn\`.
- Only applies to campaigns with manual bidding (bidType: CPM, CPC, etc.).
- LOWEST_COST campaigns may ignore unitCost.
- Each adjustment consumes 3x rate limit tokens (write operation).
- Max 50 adjustments per call.
- Each applied row lists what it sent (\`changed\`). Preview change reads each campaign and lists the changes with previous values under \`projectedRows\`.`;

export const AdjustBidsInputSchema = z
  .object({
    adAccountUrn: z
      .string()
      .min(1)
      .describe(
        "The ad account that owns every campaign in `adjustments` (e.g. urn:li:sponsoredAccount:123). LinkedIn addresses a campaign under its account."
      ),
    adjustments: z
      .array(
        z.object({
          campaignUrn: z
            .string()
            .min(1)
            .describe("The campaign URN to adjust (e.g., urn:li:sponsoredCampaign:123)"),
          amount: z.string().describe('New bid amount as a decimal string (e.g., "10.00")'),
          currencyCode: z
            .string()
            .length(3)
            .describe("ISO 4217 currency code (e.g., USD, EUR, GBP)"),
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
        "When true, validates the bid adjustments, reads each campaign (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-campaign bid changes under `projectedRows`, without prompting for confirmation or writing. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment on LinkedIn campaigns");

/** The campaign fields an adjustment writes. */
const BID_FIELDS = ["unitCost.amount", "unitCost.currencyCode"] as const;

function sentBid(a: { amount: string; currencyCode: string }) {
  return { unitCost: { amount: a.amount, currencyCode: a.currencyCode } };
}

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(
      z.object({
        campaignUrn: z.string(),
        success: z.boolean(),
        newAmount: z.string().optional(),
        currencyCode: z.string().optional(),
        ...rowChangedValuesShape,
        error: z.string().optional(),
        outcome: bulkRowOutcomeSchema.describe(
          "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (shown not to have happened, including a row skipped after a rate limit) or `unknown` (a timeout, a lost reply, a 5xx, an unrecognized 4xx). Treat `unknown` as possibly applied."
        ),
      })
    ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, the `unitCost` change (previous from a GET), or `error` when the amount is invalid or the campaign could not be read."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any LinkedIn request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment results");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

interface AdjustBidsResult {
  campaignUrn: string;
  success: boolean;
  newAmount?: string;
  currencyCode?: string;
  changed?: ChangedValue[];
  error?: string;
  outcome: BulkRowOutcome;
}

/**
 * The write outcome (#422, #444): a failure or decline before the LinkedIn
 * requests is a refusal with evidence; a failure of a request is classified by
 * what LinkedIn answered (`linkedinWriteOutcomeOptions`); a dry run states none.
 */
export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  if (input.dry_run === true) return runAdjustBids(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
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

  if (input.dry_run === true) {
    const { linkedInService } = resolveSessionServices(sdkContext);
    const capacityError = bulkCapacityDryRunError(
      TOOL_NAME,
      input.adjustments.length,
      ONE_WRITE_PER_ITEM,
      "adjustments"
    );
    const { projectedRows, readErrors } = await projectBulkRows(
      input.adjustments.map((a, i) => ({
        entityId: a.campaignUrn,
        invalid: Number(a.amount) > 0 ? undefined : "invalid bid amount",
        errorField: `adjustments.${i}.campaignUrn`,
        read: async () => {
          const current = await linkedInService.getEntity(
            "campaign",
            a.campaignUrn,
            input.adAccountUrn,
            context
          );
          return buildChangedValues(current, sentBid(a), BID_FIELDS);
        },
      })),
      capacityError ? "not read: the batch exceeds the rate limiter's capacity" : undefined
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
      results: [],
      projectedRows,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // Refuse a batch the rate limiter cannot admit in time — before the prompt
  // and before the first PATCH. One 3-token linkedin:default write per item
  // (LinkedInService.adjustBids → updateEntity; no read).
  assertLinkedInBulkCapacity(TOOL_NAME, input.adjustments.length, ONE_WRITE_PER_ITEM);

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "campaign",
    summary: input.reason ?? "Applying unitCost (bid) changes via PATCH.",
    impactPreview: input.adjustments.map((a) => a.campaignUrn),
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

  const { linkedInService } = resolveSessionServices(sdkContext);

  // Pass all adjustments to the service in one call
  markDispatched();
  const serviceResult = await linkedInService.adjustBids(
    input.adAccountUrn,
    input.adjustments.map((a) => ({
      campaignUrn: a.campaignUrn,
      bidAmount: {
        amount: a.amount,
        currencyCode: a.currencyCode,
      },
    })),
    context
  );

  const results: AdjustBidsResult[] = serviceResult.results.map((r, i) => ({
    campaignUrn: r.campaignUrn,
    success: r.success,
    newAmount: r.success ? input.adjustments[i].amount : undefined,
    currencyCode: r.success ? input.adjustments[i].currencyCode : undefined,
    // LinkedIn answers without the entity: `new` is what was sent (#514).
    ...(r.success && r.outcome === "applied"
      ? buildWrittenValues(sentBid(input.adjustments[i]!), BID_FIELDS)
      : {}),
    error: r.error,
    outcome: r.outcome,
  }));

  const totalSucceeded = results.filter((r) => r.success).length;

  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "campaign",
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

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (each `amount`
 * parses to a positive number) and projects the would-be effect — a bid
 * adjustment over N campaigns. LinkedIn has no native bid validate/preview, so
 * both axes are symbolic. Pure (no I/O):
 * `readErrors` carries what the reads found.
 */
function buildAdjustBidsEffectDryRun(
  adjustments: AdjustBidsInput["adjustments"],
  readErrors: DryRunValidationError[]
): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [...readErrors];
  adjustments.forEach((a, i) => {
    if (!Number.isFinite(Number(a.amount)) || Number(a.amount) <= 0) {
      validationErrors.push({
        code: "INVALID_BID_AMOUNT",
        message: `amount must be a positive decimal string — got ${String(a.amount)}`,
        field: `adjustments.${i}.amount`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: "campaign", requested: adjustments.length },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "linkedin_adjust_bids",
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
          `Dry run: adjusting bids on ${n} campaign(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bids were changed.` +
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
      lines.push(`  ${r.campaignUrn}: ${r.newAmount} ${r.currencyCode}`);
    } else {
      lines.push(`  ${r.campaignUrn}: FAILED - ${r.error}`);
    }
  }

  lines.push("");
  lines.push(`Timestamp: ${result.timestamp}`);

  return [
    {
      type: "text" as const,
      text: lines.join("\n"),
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
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "linkedin_ads.adjust_bids.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Single bid adjustment",
      input: {
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
        adjustments: [
          {
            campaignUrn: "urn:li:sponsoredCampaign:123456789",
            amount: "12.00",
            currencyCode: "USD",
          },
        ],
      },
    },
    {
      label: "Multiple bid adjustments",
      input: {
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
        adjustments: [
          {
            campaignUrn: "urn:li:sponsoredCampaign:111111111",
            amount: "8.50",
            currencyCode: "USD",
          },
          {
            campaignUrn: "urn:li:sponsoredCampaign:222222222",
            amount: "15.00",
            currencyCode: "USD",
          },
        ],
        reason: "Increase bids to improve delivery",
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
