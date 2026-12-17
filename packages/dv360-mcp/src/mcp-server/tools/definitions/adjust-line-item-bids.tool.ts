// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import { getEntityExamplesByCategory } from "../utils/entity-examples.js";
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
import { ensureRequiredFieldValue } from "../utils/elicitation.js";
import {
  buildNextAction,
  ConfirmationRequired,
  elicitBidChangeConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  bulkRowOutcomeSchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
  rowChangedValuesShape,
  BulkProjectedRowSchema,
  buildChangedValues,
} from "@cesteral/shared";
import type { BulkRowOutcome, BulkProjectedRow, ChangedValue } from "@cesteral/shared";

/** The one field this tool writes. */
const BID_FIELD = "bidStrategy.fixedBid.bidAmountMicros";
import {
  dv360WriteOutcomeOptions,
  dv360RowFailureOutcome,
} from "../../../services/dv360/write-outcome.js";

const TOOL_NAME = "dv360_adjust_line_item_bids";
const TOOL_TITLE = "Adjust Line Item Bids";

// Generate dynamic description with bid examples
function generateBidToolDescription(): string {
  const bidExamples = getEntityExamplesByCategory("lineItem", "bid");

  let description = `Batch update bids for multiple line items in a single operation (Tier 2 workflow tool).

**Important Notes:**
- Bid amounts must be in micros (1 USD = 1,000,000 micros)
- This tool updates fixed bids (fixedBid strategy)
- For auto-bidding, use the generic update_entity tool

**Supported Bid Updates:**`;

  bidExamples.forEach((ex) => {
    description += `\n- ${ex.operation}: ${ex.notes}`;
  });

  return description;
}

const TOOL_DESCRIPTION = generateBidToolDescription();

/**
 * Bid adjustment specification
 */
const BidAdjustmentSchema = z.object({
  advertiserId: z
    .string()
    .optional()
    .describe("Advertiser ID (leave blank to be prompted during elicitation)"),
  lineItemId: z
    .string()
    .optional()
    .describe("Line Item ID (leave blank to be prompted during elicitation)"),
  newBidMicros: z.number().int().positive().describe("New bid amount in micros"),
  reason: z.string().optional().describe("Reason for bid adjustment (audit trail)"),
});

/**
 * Input schema for adjust line item bids tool
 */
export const AdjustLineItemBidsInputSchema = z
  .object({
    adjustments: z
      .array(BidAdjustmentSchema)
      .min(1)
      .max(50)
      .describe("List of bid adjustments to apply (max 50)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bid adjustments and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bid-adjustment batch) without calling the DV360 API or prompting for confirmation. No bids are changed."
      ),
  })
  .describe("Parameters for batch bid adjustment");

/**
 * Output schema for adjust line item bids tool
 */
export const AdjustLineItemBidsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    successful: z
      .array(
        z.object({
          advertiserId: z.string(),
          lineItemId: z.string(),
          lineItemName: z.string().optional(),
          campaignId: z.string().optional(),
          insertionOrderId: z.string().optional(),
          previousBidMicros: z.number(),
          newBidMicros: z.number(),
          projected: z
            .literal(true)
            .optional()
            .describe("Set on a dry run: this row is a preview, nothing was written"),
        })
      )
      .describe(
        "Successfully adjusted line items; on a dry run, the adjustments that would apply (each `projected: true`)"
      ),
    failed: z
      .array(
        z.object({
          advertiserId: z.string().optional(),
          lineItemId: z.string().optional(),
          lineItemName: z.string().optional(),
          campaignId: z.string().optional(),
          insertionOrderId: z.string().optional(),
          error: z.string(),
          nextAction: z.string().optional(),
        })
      )
      .describe("Failed adjustments with error messages"),
    results: z
      .array(
        z.object({
          success: z.boolean(),
          advertiserId: z.string().optional(),
          lineItemId: z.string().optional(),
          error: z.string().optional(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this adjustment's write did: `applied` exactly when `success` is true; a failed row is `refused` (shown not to have happened: a check or read before its PATCH, or a DV360 4xx rejection in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, an unrecognized 4xx). Treat `unknown` as possibly applied."
          ),
          ...rowChangedValuesShape,
        })
      )
      .describe(
        "Per-adjustment outcome, in request order (`successful` and `failed` carry the detail)"
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, the bid change it would make (`changed` on `bidStrategy.fixedBid.bidAmountMicros`, previous from the read), or `error` when it would fail or could not be read."
      ),
    totalRequested: z.number().describe("Total adjustments requested"),
    successCount: z.number().describe("Number of successful adjustments"),
    failureCount: z.number().describe("Number of failed adjustments"),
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
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any DV360 write request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Batch bid adjustment result");

type AdjustLineItemBidsInput = z.infer<typeof AdjustLineItemBidsInputSchema>;
type AdjustLineItemBidsOutput = z.infer<typeof AdjustLineItemBidsOutputSchema>;

/**
 * Adjust line item bids tool logic
 */
export async function adjustLineItemBidsLogic(
  input: AdjustLineItemBidsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<AdjustLineItemBidsOutput> {
  // The write outcome (#422): a failure before the first DV360 write request
  // (validation, capacity, a declined or unanswerable confirmation or
  // question) is a refusal with evidence; the batch's own outcome follows from
  // its rows (`bulkWriteOutcome`); a dry run states none.
  if (input.dry_run === true) return runAdjustLineItemBids(input, context, sdkContext);
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, () =>
    runAdjustLineItemBids(input, context, sdkContext)
  );
}

async function runAdjustLineItemBids(
  input: AdjustLineItemBidsInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined
): Promise<AdjustLineItemBidsOutput> {
  // Effect-class write: no canonical entity snapshot. Capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  // Per adjustment: GET the line item (1 token) then PATCH it with the fetched
  // entity passed through, so no second GET (1 token) — both on
  // `dv360:${advertiserId}` (DV360Service.getEntity / updateEntity). Items are
  // grouped by advertiser; one whose advertiserId is still to be elicited
  // cannot be projected and is not counted.
  const { dv360Service } = resolveSessionServices(sdkContext);
  const capacityChecks = dv360Service.bulkCapacityChecks(
    TOOL_NAME,
    input.adjustments.map((a) => a.advertiserId?.trim() || undefined),
    [1, 1]
  );

  if (input.dry_run === true) {
    const projection = await projectAdjustBids(
      input.adjustments,
      bulkCapacityDryRunErrors(capacityChecks),
      dv360Service,
      context
    );
    return {
      confirmed: true,
      successful: projection.successful,
      failed: projection.failed,
      results: [],
      projectedRows: projection.projectedRows,
      totalRequested: input.adjustments.length,
      // The projection, not an outcome: nothing was written.
      successCount: projection.successful.length,
      failureCount: projection.failed.length,
      timestamp: new Date().toISOString(),
      dryRun: projection.dryRun,
      dispatchedCapability,
    };
  }

  // Operator-supplied audit reasons are per-adjustment (finding M1). Collect the
  // distinct non-empty ones so they surface in the confirmation prompt and the
  // governed effect summary instead of being dropped silently.
  const adjustmentReasons = [
    ...new Set(input.adjustments.map((a) => a.reason).filter((r): r is string => Boolean(r))),
  ];

  // Refuse a batch the rate limiter cannot admit in time — before the
  // confirmation prompt, any field elicitation, and any upstream call.
  assertBulkCapacityAll(capacityChecks);

  const confirmed = await elicitBidChangeConfirmation({
    count: input.adjustments.length,
    entityLabel: "line item",
    summary:
      adjustmentReasons.length > 0
        ? adjustmentReasons.join("; ")
        : "Applying fixedBid micros changes (1 USD = 1,000,000 micros).",
    impactPreview: input.adjustments.map((a) => a.lineItemId ?? "(to elicit)"),
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      successful: [],
      failed: [],
      results: [],
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The batch was declined at the confirmation prompt"),
    };
  }

  const successful: Array<{
    advertiserId: string;
    lineItemId: string;
    lineItemName?: string;
    campaignId?: string;
    insertionOrderId?: string;
    previousBidMicros: number;
    newBidMicros: number;
  }> = [];
  const results: Array<{
    success: boolean;
    advertiserId?: string;
    lineItemId?: string;
    error?: string;
    outcome: BulkRowOutcome;
    changed?: ChangedValue[];
    changedOmitted?: number;
  }> = [];
  const failed: Array<{
    advertiserId?: string;
    lineItemId?: string;
    lineItemName?: string;
    campaignId?: string;
    insertionOrderId?: string;
    error: string;
    nextAction?: string;
  }> = [];

  // Resolve every missing id BEFORE the first write. A question ends the call
  // with `input_required` and the handler re-runs from the top on the retry
  // (#244), so a question asked after item 1's PATCH would repeat that PATCH.
  // `operation` names the item: the answer is keyed by the exact prompt text,
  // so two items missing the same field must not share one prompt (and one
  // answer). A declined or empty answer fails that item only; a question
  // (`ConfirmationRequired`) is never an item failure and always propagates.
  const resolved: Array<{ advertiserId?: string; lineItemId?: string; error?: unknown }> = [];
  for (const [index, adjustment] of input.adjustments.entries()) {
    const operation = `batch bid adjustment ${index + 1} of ${input.adjustments.length}`;
    const ids: { advertiserId?: string; lineItemId?: string; error?: unknown } = {
      advertiserId: adjustment.advertiserId ?? undefined,
      lineItemId: adjustment.lineItemId ?? undefined,
    };
    try {
      ids.advertiserId = await ensureRequiredFieldValue({
        fieldName: "advertiserId",
        fieldLabel: "Advertiser ID",
        entityType: "line item",
        operation,
        sdkContext,
        currentValue: ids.advertiserId,
      });
      ids.lineItemId = await ensureRequiredFieldValue({
        fieldName: "lineItemId",
        fieldLabel: "Line Item ID",
        entityType: "line item",
        operation,
        sdkContext,
        currentValue: ids.lineItemId,
      });
    } catch (error) {
      if (error instanceof ConfirmationRequired) throw error;
      ids.error = error;
    }
    resolved.push(ids);
  }

  // Process each adjustment
  for (const [index, adjustment] of input.adjustments.entries()) {
    const ids = resolved[index];
    const advertiserId: string | undefined = ids.advertiserId;
    const lineItemId: string | undefined = ids.lineItemId;
    let lineItemName: string | undefined;
    let campaignId: string | undefined;
    let insertionOrderId: string | undefined;
    // Whether this row's PATCH was about to leave: the read of the line item,
    // the fixed-bid check and the id resolution before it change nothing.
    let dispatched = false;
    try {
      if (ids.error) throw ids.error;
      const resolvedAdvertiserId = ids.advertiserId as string;
      const resolvedLineItemId = ids.lineItemId as string;

      const entityIds = {
        advertiserId: resolvedAdvertiserId,
        lineItemId: resolvedLineItemId,
      };

      // Get current line item to extract previous bid
      const currentLineItem = (await dv360Service.getEntity("lineItem", entityIds, context)) as any;

      // This tool only changes fixed bids (see its description). A line item
      // on another strategy (maximizeSpendAutoBid, performanceGoalAutoBid, …)
      // would get a `fixedBid` merged next to it, so the PATCH would either
      // be rejected or switch the line item's bidding strategy. Fail the item
      // instead, before anything is written.
      const fixedBid = currentLineItem.bidStrategy?.fixedBid;
      if (!fixedBid) {
        const strategy = Object.keys(currentLineItem.bidStrategy ?? {}).join(", ") || "none";
        throw new Error(
          `Line item ${resolvedLineItemId} does not use a fixed bid (bidStrategy: ${strategy}); ` +
            "dv360_adjust_line_item_bids only changes bidStrategy.fixedBid.bidAmountMicros. " +
            "Use dv360_update_entity to change an automated bid strategy."
        );
      }
      // DV360 API returns int64 fields as strings — convert to number
      const previousBidMicros = Number(fixedBid.bidAmountMicros ?? 0);

      // Update bid — DV360 API expects int64 as string for bidAmountMicros
      // Pass currentLineItem to avoid redundant GET inside updateEntity
      const updated = await dv360Service.updateEntity(
        "lineItem",
        entityIds,
        {
          bidStrategy: {
            fixedBid: {
              bidAmountMicros: String(adjustment.newBidMicros),
            },
          },
        },
        BID_FIELD,
        context,
        currentLineItem as Record<string, unknown>,
        () => {
          dispatched = true;
        }
      );

      lineItemName = currentLineItem.displayName as string | undefined;
      campaignId = currentLineItem.campaignId as string | undefined;
      insertionOrderId = currentLineItem.insertionOrderId as string | undefined;

      successful.push({
        advertiserId: resolvedAdvertiserId,
        lineItemId: resolvedLineItemId,
        lineItemName,
        campaignId,
        insertionOrderId,
        previousBidMicros,
        newBidMicros: adjustment.newBidMicros,
      });
      results.push({
        success: true,
        advertiserId: resolvedAdvertiserId,
        lineItemId: resolvedLineItemId,
        outcome: "applied",
        ...buildChangedValues(currentLineItem, updated, [BID_FIELD]),
      });
    } catch (error: any) {
      const message: string = error.message || String(error);
      results.push({
        success: false,
        advertiserId,
        lineItemId,
        error: message,
        outcome: dv360RowFailureOutcome(error, dispatched),
      });
      failed.push({
        advertiserId,
        lineItemId,
        lineItemName,
        campaignId,
        insertionOrderId,
        error: message,
        nextAction:
          !advertiserId || !lineItemId
            ? buildNextAction({
                kind: "list-entity",
                tool: "dv360_list_entities",
                entityType: "lineItem",
                field: !advertiserId ? "advertiserId" : "lineItemId",
              })
            : buildNextAction({
                kind: "read-resource",
                uri: "entity-schema://dv360/lineItem",
                purpose: "line item bidStrategy fields before retrying the failed adjustment",
              }),
      });
    }
  }

  const effect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "line_item",
      requested: input.adjustments.length,
      succeeded: successful.length,
      failed: failed.length,
      // Record the operator-supplied per-adjustment audit reasons into the
      // governed effect summary (finding M1) so they survive into the tool
      // response / audit log instead of being dropped. The summary holds scalars,
      // so the distinct reasons are joined into one field.
      ...(adjustmentReasons.length > 0 ? { reason: adjustmentReasons.join("; ") } : {}),
    },
  };

  return {
    confirmed: true,
    successful,
    failed,
    results,
    totalRequested: input.adjustments.length,
    successCount: successful.length,
    failureCount: failed.length,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: bulkWriteOutcome(results),
  };
}

/**
 * Symbolic effect dry-run for `adjust_bids`. Validates the batch (each
 * `newBidMicros` is a positive integer), reads each line item the way the
 * execute path does and projects what it would do: `successful` carries
 * previous -> new bid, `failed` the line items the real call would refuse (no
 * fixed bid, unreadable), each also a validation error. DV360 has no native bid
 * validate/preview, so both axes are symbolic. A batch the limiter already
 * refuses is not read (the reads are the calls the refusal prevents), and an
 * adjustment whose ids are still to be elicited cannot be read.
 */
async function projectAdjustBids(
  adjustments: AdjustLineItemBidsInput["adjustments"],
  capacityErrors: DryRunValidationError[],
  dv360Service: ReturnType<typeof resolveSessionServices>["dv360Service"],
  context: RequestContext
): Promise<{
  dryRun: EffectDryRunResult;
  successful: AdjustLineItemBidsOutput["successful"];
  failed: AdjustLineItemBidsOutput["failed"];
  projectedRows: BulkProjectedRow[];
}> {
  const validationErrors: DryRunValidationError[] = [...capacityErrors];
  const projectedRows: BulkProjectedRow[] = [];
  const successful: AdjustLineItemBidsOutput["successful"] = [];
  const failed: AdjustLineItemBidsOutput["failed"] = [];
  // Rows not read because the batch was refused on capacity.
  let skipped = 0;

  for (const [i, a] of adjustments.entries()) {
    if (!Number.isInteger(a.newBidMicros) || a.newBidMicros <= 0) {
      const message = `newBidMicros must be a positive integer (micros) — got ${String(a.newBidMicros)}`;
      validationErrors.push({
        code: "INVALID_BID_MICROS",
        message,
        field: `adjustments.${i}.newBidMicros`,
      });
      projectedRows.push({
        index: i,
        entityId: a.lineItemId?.trim() || undefined,
        projected: true,
        error: message,
      });
      continue;
    }
    const advertiserId = a.advertiserId?.trim() || undefined;
    const lineItemId = a.lineItemId?.trim() || undefined;
    // A row with a missing id is a failure of the preview, not a row to skip:
    // the real call would prompt for the id, which a dry run cannot do, so it
    // could not tell whether the row would apply.
    const missing = !lineItemId ? "lineItemId" : !advertiserId ? "advertiserId" : undefined;
    if (missing || !advertiserId || !lineItemId) {
      const message =
        `adjustments.${i}.${missing ?? "lineItemId"} is missing or empty, so this row cannot be previewed. ` +
        "Supply it (a real call would prompt for it).";
      validationErrors.push({
        code: missing === "advertiserId" ? "MISSING_ADVERTISER_ID" : "MISSING_LINE_ITEM_ID",
        message,
        field: `adjustments.${i}.${missing ?? "lineItemId"}`,
      });
      failed.push({ advertiserId, lineItemId, error: message });
      projectedRows.push({ index: i, entityId: lineItemId, projected: true, error: message });
      continue;
    }
    if (capacityErrors.length > 0) {
      skipped += 1;
      projectedRows.push({
        index: i,
        entityId: lineItemId,
        projected: true,
        error: "not read: the batch exceeds the rate limiter's capacity",
      });
      continue;
    }

    const refuse = (code: string, message: string, extra?: { lineItemName?: string }) => {
      validationErrors.push({ code, message, field: `adjustments.${i}.lineItemId` });
      failed.push({ advertiserId, lineItemId, ...extra, error: message });
      projectedRows.push({ index: i, entityId: lineItemId, projected: true, error: message });
    };
    try {
      const current = (await dv360Service.getEntity(
        "lineItem",
        { advertiserId, lineItemId },
        context
      )) as any;
      const fixedBid = current?.bidStrategy?.fixedBid;
      if (!fixedBid) {
        const strategy = Object.keys(current?.bidStrategy ?? {}).join(", ") || "none";
        refuse(
          "NOT_FIXED_BID",
          `Line item ${lineItemId} does not use a fixed bid (bidStrategy: ${strategy}); ` +
            "dv360_adjust_line_item_bids only changes bidStrategy.fixedBid.bidAmountMicros.",
          { lineItemName: current?.displayName }
        );
        continue;
      }
      successful.push({
        advertiserId,
        lineItemId,
        lineItemName: current.displayName as string | undefined,
        campaignId: current.campaignId as string | undefined,
        insertionOrderId: current.insertionOrderId as string | undefined,
        previousBidMicros: Number(fixedBid.bidAmountMicros ?? 0),
        newBidMicros: a.newBidMicros,
        projected: true,
      });
      // DV360 carries int64 micros as a string; the projection keeps that form.
      projectedRows.push({
        index: i,
        entityId: lineItemId,
        projected: true,
        ...buildChangedValues(
          current,
          { bidStrategy: { fixedBid: { bidAmountMicros: String(a.newBidMicros) } } },
          [BID_FIELD]
        ),
      });
    } catch (err: any) {
      refuse(
        "LINE_ITEM_READ_FAILED",
        `Could not read line item ${lineItemId}: ${err?.message ?? String(err)}`
      );
    }
  }

  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: {
      entity_label: "line_item",
      requested: adjustments.length,
      // A preview, never an applied change: nothing was written.
      projected: true,
      projected_changes: successful.length,
      projected_failed: failed.length,
      ...(skipped > 0 ? { projected_skipped: skipped } : {}),
      applied: 0,
    },
  };

  const dryRun = assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    "dv360_adjust_line_item_bids",
    { requiresValidation: true, requiresSimulation: true }
  );
  return { dryRun, successful, failed, projectedRows };
}

/**
 * Format response for MCP client
 */
export function adjustLineItemBidsResponseFormatter(
  result: AdjustLineItemBidsOutput
): McpTextContent[] {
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
          (result.successful.length > 0
            ? `\n\nProjected bid changes (NOT applied; a preview only):\n${JSON.stringify(result.successful, null, 2)}`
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
  const summary = `Batch bid adjustment completed: ${result.successCount}/${result.totalRequested} successful`;
  const successList =
    result.successful.length > 0
      ? `\n\nSuccessful adjustments:\n${JSON.stringify(result.successful, null, 2)}`
      : "";
  const failedList =
    result.failed.length > 0
      ? `\n\nFailed adjustments:\n${JSON.stringify(result.failed, null, 2)}`
      : "";

  // Add helpful reminder about bid format
  const note = `\n\nNote: Reminder: Bid amounts are in micros (1 USD = 1,000,000 micros). This tool updates fixed bids only.`;

  return [
    {
      type: "text" as const,
      text: `${summary}${successList}${failedList}${note}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

/**
 * Adjust Line Item Bids Tool Definition
 */
export const adjustLineItemBidsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: AdjustLineItemBidsInputSchema,
  outputSchema: AdjustLineItemBidsOutputSchema,
  inputExamples: [
    {
      label: "Adjust a single line item bid",
      input: {
        adjustments: [
          {
            advertiserId: "1234567",
            lineItemId: "7654321",
            newBidMicros: 4500000,
            reason: "Increase bid due to underdelivery",
          },
        ],
      },
    },
    {
      label: "Batch adjust multiple line items",
      input: {
        adjustments: [
          { advertiserId: "1234567", lineItemId: "7654321", newBidMicros: 4500000 },
          { advertiserId: "1234567", lineItemId: "7654322", newBidMicros: 3200000 },
          {
            advertiserId: "1234567",
            lineItemId: "7654323",
            newBidMicros: 6000000,
            reason: "Priority placement",
          },
        ],
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "dv360.adjust_bids.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: adjustLineItemBidsLogic,
  responseFormatter: adjustLineItemBidsResponseFormatter,
  untrustedContent: {
    structuredPaths: [
      "$.successful",
      "$.failed",
      "$.results",
      "$.projectedRows",
      "$.writeOutcome.evidence",
    ],
    contentBlocks: [0],
  },
};
