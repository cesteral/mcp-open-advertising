// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import {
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
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
  buildWrittenValues,
} from "@cesteral/shared";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  BulkProjectedRow,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_adjust_bids";
const TOOL_TITLE = "Adjust TTD Ad Group Bids";
const TOOL_DESCRIPTION = `Batch adjust bid CPMs for multiple The Trade Desk ad groups.

For each ad group, the tool sends one partial \`PUT /v3/adgroup\` containing only the ad group ID and the changed \`RTBAttributes.BaseBidCPM\` / \`MaxBidCPM\`. TTD updates are partial — fields not sent are left unchanged — so no other ad group setting is touched.

Each row reports the bids it wrote (\`changed\`: field, previous, new). \`previous\` is there only when the ad group was read for its currency (no \`currencyCode\` sent); Preview change reads each ad group and lists the changes with previous values under \`projectedRows\`.

**Currency:** each bid is sent as \`{ Amount, CurrencyCode }\`. When \`currencyCode\` is omitted, the tool reads the ad group and reuses the currency of its current bid (falling back to the advertiser's currency); if neither can be found, that adjustment fails rather than guessing.

**Note:** TTD has no optimistic locking, so the last write wins. Avoid adjusting the same ad group from parallel calls.`;

export const AdjustBidsInputSchema = z
  .object({
    adjustments: z
      .array(
        z
          .object({
            adGroupId: z.string().min(1).describe("Ad group ID"),
            baseBidCpm: z.number().positive().optional().describe("New base bid CPM amount"),
            maxBidCpm: z.number().positive().optional().describe("New max bid CPM amount"),
            currencyCode: z
              .string()
              .optional()
              .describe(
                "ISO 4217 currency code of the amounts. Omit to reuse the ad group's current bid currency (or the advertiser's)."
              ),
          })
          .refine((adj) => adj.baseBidCpm !== undefined || adj.maxBidCpm !== undefined, {
            message: "At least one of baseBidCpm or maxBidCpm must be provided",
          })
      )
      .min(1)
      .max(50)
      .describe("Array of bid adjustments (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bid adjustments, reads each ad group (GET only) and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) and the per-ad-group bid changes under `projectedRows`, without prompting for confirmation or writing. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment");

/** The bid fields a row can change, as dot paths of the ad group. */
const BID_FIELDS = ["RTBAttributes.BaseBidCPM", "RTBAttributes.MaxBidCPM"] as const;

/** The bid fields an adjustment sends: only the ones it sets. */
function sentBidFields(rtb: Record<string, unknown> | undefined): string[] {
  return BID_FIELDS.filter((f) => rtb?.[f.split(".")[1]] !== undefined);
}

export const AdjustBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z
      .array(
        z.object({
          adGroupId: z.string(),
          success: z.boolean(),
          ...rowChangedValuesShape,
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this row's bid change did: `applied` exactly when `success` is true; a failed row is `refused` (the ad group could not be read or its currency found, so no write was sent, or TTD answered the update with an HTTP 429, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 2xx that does not confirm the ad group). Treat `unknown` as possibly applied."
          ),
        })
      )
      .describe(
        "Per-ad-group results. An applied row lists the `RTBAttributes.BaseBidCPM` / `MaxBidCPM` it sent under `changed` (`{ Amount, CurrencyCode }`, `new` from TTD's answer). When the ad group was read for its currency, `previous` is the read and only a bid that differs is listed; otherwise there is no `previous` (a dry run shows it). A failed row has none."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, the bids it would change (`changed`, previous from a GET, new as the PUT would send it), or `error` when the ad group could not be read or its currency found."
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any TTD request stopped it (capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bid adjustment results");

type AdjustBidsInput = z.infer<typeof AdjustBidsInputSchema>;
type AdjustBidsOutput = z.infer<typeof AdjustBidsOutputSchema>;

/**
 * The write outcome (#422): a failure before the TTD requests (capacity,
 * validation, a declined or unanswerable confirmation) is a refusal with
 * evidence; the batch's own outcome follows from its rows (`bulkWriteOutcome`); a
 * dry run states none.
 */
export async function adjustBidsLogic(
  input: AdjustBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustBidsOutput> {
  if (input.dry_run === true) return runAdjustBids(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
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

  const { ttdService } = resolveSessionServices(sdkContext);
  const capacityCheck = ttdService.bulkCapacityCheck(
    TOOL_NAME,
    input.adjustments.length,
    adjustBidsCostPerItem(input.adjustments)
  );

  if (input.dry_run === true) {
    const { dryRun, projectedRows } = await buildAdjustBidsEffectDryRun(
      input.adjustments,
      bulkCapacityDryRunErrors([capacityCheck]),
      ttdService,
      context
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

  // Refuse a batch the rate limiter cannot admit in time — before the
  // confirmation prompt and before any upstream call.
  assertBulkCapacityAll([capacityCheck]);

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "ad group",
    summary: "Applying BaseBidCPM/MaxBidCPM changes via a partial PUT per ad group.",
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
      writeOutcome: refusedBeforeDispatch("The bid change was declined at the confirmation prompt"),
    };
  }

  markDispatched();
  const { results } = await ttdService.adjustBids(input.adjustments, context);

  const succeeded = results.filter((r) => r.success).length;

  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "ad_group",
      requested: input.adjustments.length,
      succeeded,
      failed: input.adjustments.length - succeeded,
    },
  };

  return {
    confirmed: true,
    totalRequested: input.adjustments.length,
    successCount: succeeded,
    failureCount: input.adjustments.length - succeeded,
    // A row reports the bids it changed, not the ad group (#514).
    results: results.map((r, i) => ({
      adGroupId: r.adGroupId,
      success: r.success,
      ...(r.success ? rowBidChanges(r.previous, r.entity, input.adjustments[i]) : {}),
      error: r.error,
      outcome: r.outcome,
    })),
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Effect dry-run for `adjust_bids`. Validates the batch (each present
 * BaseBidCPM/MaxBidCPM is a positive number), reads each ad group the way the
 * execute path does before its PUT (GET, plus the advertiser when the ad group
 * names no bid currency) to project its bid change (`projectedRows`), and
 * projects the would-be effect: a bid adjustment over N ad groups. TTD has no
 * native bid validate or preview, so validation and the effect are symbolic.
 * A batch that fails validation or the rate limiter is not read.
 */
async function buildAdjustBidsEffectDryRun(
  adjustments: AdjustBidsInput["adjustments"],
  capacityErrors: DryRunValidationError[],
  ttdService: ReturnType<typeof resolveSessionServices>["ttdService"],
  context: RequestContext
): Promise<{ dryRun: EffectDryRunResult; projectedRows: BulkProjectedRow[] }> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const invalid = new Set<number>();
  adjustments.forEach((a, i) => {
    for (const [field, value] of [
      ["baseBidCpm", a.baseBidCpm],
      ["maxBidCpm", a.maxBidCpm],
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
        invalid.add(i);
        validationErrors.push({
          code: "INVALID_BID_CPM",
          message: `${field} must be a positive number — got ${String(value)}`,
          field: `adjustments.${i}.${field}`,
        });
      }
    }
  });

  const projectedRows: BulkProjectedRow[] = [];
  if (capacityErrors.length > 0) {
    adjustments.forEach((a, i) =>
      projectedRows.push({
        index: i,
        entityId: a.adGroupId,
        projected: true,
        error: "not read: the batch exceeds the rate limiter's capacity",
      })
    );
  } else {
    const toRead = adjustments.filter((_, i) => !invalid.has(i));
    const previews = await ttdService.previewBidAdjustments(toRead, context);
    let next = 0;
    adjustments.forEach((a, i) => {
      if (invalid.has(i)) {
        projectedRows.push({
          index: i,
          entityId: a.adGroupId,
          projected: true,
          error: "invalid bid amount",
        });
        return;
      }
      const preview = previews[next++];
      if (preview.error !== undefined || !preview.previous) {
        const message = `adjustments[${i}]: ${preview.error ?? "the ad group could not be read"}`;
        validationErrors.push({
          code: "ENTITY_READ_FAILED",
          message,
          field: `adjustments.${i}.adGroupId`,
        });
        projectedRows.push({ index: i, entityId: a.adGroupId, projected: true, error: message });
        return;
      }
      projectedRows.push({
        index: i,
        entityId: a.adGroupId,
        projected: true,
        ...buildChangedValues(
          preview.previous,
          { RTBAttributes: preview.rtb },
          sentBidFields(preview.rtb)
        ),
      });
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: "ad_group", requested: adjustments.length },
  };

  const dryRun = assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "ttd_adjust_bids",
    { requiresValidation: true, requiresSimulation: true }
  );
  return { dryRun, projectedRows };
}

/**
 * `consume` calls one adjustment makes on `ttd:client:{quotaClient}` (TtdService.adjustBids,
 * ttd-service.ts): an item WITH `currencyCode` sends only the partial PUT
 * (`[1]`); an item WITHOUT reads the ad group first (`resolveAdGroupBidCurrency`
 * → `getEntity`, 1 token) and then PUTs (`[1, 1]`). A mixed batch is modelled
 * at the higher cost for every item (conservative). The per-advertiser currency
 * lookup — made only when the ad group carries no bid currency, once per
 * advertiser — cannot be known up front and is not counted. A dry run reads
 * every ad group (1 token each), never more than this.
 */
function adjustBidsCostPerItem(adjustments: AdjustBidsInput["adjustments"]): number[] {
  return adjustments.every((a) => a.currencyCode) ? [1] : [1, 1];
}

/**
 * The bids an applied row wrote: `previous -> new` when the ad group was read
 * before the PUT (for its currency), else the written bids with `new` only;
 * no read is made only for this.
 */
function rowBidChanges(
  previous: Record<string, unknown> | undefined,
  answer: unknown,
  adj: AdjustBidsInput["adjustments"][number]
) {
  const fields = BID_FIELDS.filter((f) =>
    f.endsWith("BaseBidCPM") ? adj.baseBidCpm !== undefined : adj.maxBidCpm !== undefined
  );
  return previous
    ? buildChangedValues(previous, answer, fields)
    : buildWrittenValues(answer, fields);
}

/** A TTD money object as `4.5 USD`, or `unset`. */
function fmtBid(bid: unknown): string {
  const b = bid as { Amount?: unknown; CurrencyCode?: unknown } | null | undefined;
  if (b?.Amount === undefined) return "unset";
  return `${String(b.Amount)}${b.CurrencyCode ? ` ${String(b.CurrencyCode)}` : ""}`;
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
          ((result.projectedRows ?? []).length > 0
            ? `\n\nProjected changes (NOT applied; a preview only):\n${JSON.stringify(result.projectedRows, null, 2)}`
            : "") +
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
  const summary = result.results
    .map((r) => {
      if (r.success) {
        const changes = (r.changed ?? []).map((c) => {
          const label = c.field.endsWith("BaseBidCPM") ? "base" : "max";
          return c.valueOmitted
            ? `${label} changed`
            : `${label} ${fmtBid(c.previous)} -> ${fmtBid(c.new)}`;
        });
        return `  [OK] ${r.adGroupId}: ${changes.length > 0 ? changes.join(", ") : "no change"}`;
      }
      return `  ✗ ${r.adGroupId}: ${r.error}`;
    })
    .join("\n");

  return [
    {
      type: "text" as const,
      text: `Bid adjustments: ${result.successCount}/${result.totalRequested} succeeded\n\n${summary}\n\nTimestamp: ${result.timestamp}`,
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
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.adjust_bids.v1",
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
      label: "Adjust a single ad group bid",
      input: {
        adjustments: [{ adGroupId: "ag789ghi", baseBidCpm: 4.5 }],
      },
    },
    {
      label: "Batch adjust multiple ad groups",
      input: {
        adjustments: [
          { adGroupId: "ag001", baseBidCpm: 3.0, maxBidCpm: 8.0 },
          { adGroupId: "ag002", baseBidCpm: 5.5 },
          { adGroupId: "ag003", maxBidCpm: 12.0, currencyCode: "EUR" },
        ],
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
