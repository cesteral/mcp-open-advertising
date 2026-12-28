// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertBulkCapacityAll, bulkCapacityDryRunErrors } from "../utils/bulk-capacity.js";
import {
  BulkProjectedRowSchema,
  rowChangedValuesShape,
  elicitBidChangeConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  NativeEffectDryRunResultSchema,
  McpError,
  JsonRpcErrorCode,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  bulkRowOutcomeSchema,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { gadsWriteOutcomeOptions } from "../../../services/gads/write-outcome.js";
import {
  changedBids,
  type AdGroupBids,
  type GAdsValidationVerdict,
} from "../../../services/gads/gads-service.js";
import type {
  BulkProjectedRow,
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  NativeEffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "gads_adjust_bids";
const TOOL_TITLE = "Google Ads Bid Adjustment";
const TOOL_DESCRIPTION = `Batch adjust ad group bids with safe read-modify-write pattern.

For each ad group, the tool:
1. Reads the current ad group to capture previous bid values
2. Applies the new CPC and/or CPM bid amounts
3. Writes the update via the :mutate endpoint with a targeted updateMask

Returns both previous and new values for audit trail (each applied row's \`changed\`).

**Bid amounts are in micros of the account's currency** (1,000,000 micros = 1 unit). For example:
- a CPC of 1.50 = "1500000"
- a CPM of 5.00 = "5000000"

**Dry run** (\`dry_run: true\`): reads every ad group's current bids with one GAQL query and returns each one's current and projected CPC/CPM under \`projectedBids\`, and what each adjustment would change under \`projectedRows\`. An ad group that is not found or is removed fails the dry run. Otherwise the exact update operations the real call would send go to Google Ads' \`adGroups:mutate\` with \`validateOnly: true\`, at most one update per ad group in each request (Google refuses two updates of one ad group in one request), and Google's verdict is the result: the dry run passes only if every request does. Nothing is changed and no confirmation is asked for.

Up to 50 ad groups can be adjusted in a single call.

**Note:** Uses a read-modify-write pattern. Concurrent bid adjustments to the same ad group may cause one update to overwrite the other. Avoid adjusting the same ad group in parallel.`;

export const AdjustBidsInputSchema = z
  .object({
    customerId: CustomerIdSchema,
    adjustments: z
      .array(
        z
          .object({
            adGroupId: z.string().min(1).describe("Ad group ID"),
            cpcBidMicros: z
              .string()
              .optional()
              .describe("New CPC bid in micros of the account's currency (1,000,000 = 1 unit)"),
            cpmBidMicros: z
              .string()
              .optional()
              .describe("New CPM bid in micros of the account's currency (1,000,000 = 1 unit)"),
          })
          .superRefine((adj, ctx) => {
            if (adj.cpcBidMicros === undefined && adj.cpmBidMicros === undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "At least one of cpcBidMicros or cpmBidMicros must be provided",
              });
            }
          })
      )
      .min(1)
      .max(50)
      .describe("Array of bid adjustments (max 50)"),
    reason: z
      .string()
      .optional()
      .describe("Optional reason for the bid adjustment (for audit trail)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, checks the adjustments, reads each ad group's current bids (returned under `projectedBids` with the projected ones), then sends the exact update operations to Google Ads with `validateOnly: true` and returns Google's verdict under `dryRun`. If a local check fails, or an ad group is not found or is removed, Google is not asked to validate and the result says `validationSource: \"symbolic\"`. No bids are changed and no confirmation is asked for."
      ),
  })
  .describe("Parameters for batch Google Ads bid adjustment");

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
        adGroupName: z.string().optional(),
        success: z.boolean(),
        outcome: bulkRowOutcomeSchema.describe(
          "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (nothing was sent for it, or Google Ads rejected its update with a 4xx it documents as rejecting the whole request) or `unknown` (a timeout, a lost reply, a 5xx, any other 4xx, a 2xx that does not confirm the update). Treat `unknown` as possibly applied."
        ),
        previousCpcBidMicros: z.string().optional(),
        previousCpmBidMicros: z.string().optional(),
        newCpcBidMicros: z.string().optional(),
        newCpmBidMicros: z.string().optional(),
        ...rowChangedValuesShape,
        error: z.string().optional(),
      })
    ),
    timestamp: z.string().datetime(),
    dryRun: NativeEffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No bids were changed."
    ),
    projectedBids: z
      .array(
        z.object({
          adGroupId: z.string(),
          adGroupName: z.string().optional(),
          adGroupStatus: z.string().optional(),
          currentCpcBidMicros: z.string().optional(),
          currentCpmBidMicros: z.string().optional(),
          projectedCpcBidMicros: z.string().optional(),
          projectedCpmBidMicros: z.string().optional(),
        })
      )
      .optional()
      .describe(
        "Dry run only, a preview: one entry per adjustment whose ad group was found, in input order, as the write applies them. `current*` are the ad group's bids before that adjustment: as read, or as an earlier adjustment of the same ad group in this batch leaves them. `projected*` are its bids after it: the new value where one is given, else the `current*` one. Nothing was changed."
      ),
    projectedRows: z
      .array(BulkProjectedRowSchema)
      .optional()
      .describe(
        "Present only on a dry run: per adjustment, in input order, each sent bid (`cpcBidMicros`, `cpmBidMicros`) with its current and new value (`changed`; `[]` when nothing differs, no `previous` when Google returns no such bid), or `error` when the ad group cannot be adjusted or was not read."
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
        "What the batch did: `applied` when every ad group's update applied, `refused` (with evidence) when a check before any Google Ads request stopped it (capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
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
  // Effect-class write: no canonical entity snapshot. Capability is
  // `adjust_bids` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "adjust_bids",
    canonicalEntityKind: null,
  };

  // Per adjustment (GAdsService.adjustBids, sequential): a one-row GAQL read of
  // the ad group (gaqlSearch → searchPage, 1 token) then a single-operation
  // `:mutate` (1 token), both on `gads:${customerId}`. The mutate is skipped for
  // an ad group that is not found; the projection assumes it is found.
  const { gadsService } = resolveSessionServices(sdkContext);
  const capacityCheck = gadsService.bulkCapacityCheck(
    TOOL_NAME,
    input.customerId,
    input.adjustments.length,
    [1, 1]
  );

  if (input.dry_run === true) {
    const { dryRun, projectedBids, projectedRows } = await runAdjustBidsEffectDryRun(
      input,
      bulkCapacityDryRunErrors([capacityCheck]),
      gadsService,
      context
    );
    return {
      confirmed: true,
      totalRequested: input.adjustments.length,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: new Date().toISOString(),
      dryRun,
      ...(projectedBids ? { projectedBids } : {}),
      projectedRows,
      dispatchedCapability,
    };
  }

  // The write outcome (#444): a capacity refusal, a declined confirmation or any
  // failure before the first update is a refusal with evidence; each ad group
  // states its own outcome and the batch's follows from its rows.
  return withWriteFailureOutcome(gadsWriteOutcomeOptions, async (markDispatched) => {
    // Refuse a batch the rate limiter cannot admit in time — before the
    // confirmation prompt and before any upstream call.
    assertBulkCapacityAll([capacityCheck]);

    const confirmed = await elicitBidChangeConfirmation({
      count: input.adjustments.length,
      entityLabel: "ad group",
      summary: input.reason ?? "Applying CPC/CPM bid changes.",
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

    markDispatched();
    const { results } = await gadsService.adjustBids(input.customerId, input.adjustments, context);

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
      results: results.map((r) => ({
        adGroupId: r.adGroupId,
        adGroupName: r.adGroupName,
        success: r.success,
        previousCpcBidMicros: r.previousCpcBidMicros,
        previousCpmBidMicros: r.previousCpmBidMicros,
        newCpcBidMicros: r.newCpcBidMicros,
        newCpmBidMicros: r.newCpmBidMicros,
        ...(r.changed ? { changed: r.changed } : {}),
        outcome: r.outcome,
        error: r.error,
      })),
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: bulkWriteOutcome(results),
    };
  });
}

const DRY_RUN_PROMISES = { requiresValidation: true, requiresSimulation: true } as const;

/** Google Ads CPC/CPM bids are int64 micros strings: digits only, > 0, at most int64 max. */
function isPositiveIntMicros(s: string): boolean {
  const t = s.trim();
  if (!/^\d+$/.test(t) || !/[1-9]/.test(t)) return false;
  try {
    return BigInt(t) <= 9223372036854775807n;
  } catch {
    return false;
  }
}

/**
 * The checks that need no API call: each present CPC/CPM is a valid positive
 * int64 micros string (the real call forwards it verbatim to `:mutate`, so
 * "1.5", "1e6", "-1", "0" would be refused there), and each ad group id is
 * numeric (an int64; the real call refuses anything else before sending).
 */
function localBidErrors(adjustments: AdjustBidsInput["adjustments"]): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];
  adjustments.forEach((a, i) => {
    if (!/^\d+$/.test(a.adGroupId)) {
      errors.push({
        code: "INVALID_AD_GROUP_ID",
        message: `adGroupId must be a numeric ad group ID, got ${JSON.stringify(a.adGroupId)}`,
        field: `adjustments.${i}.adGroupId`,
      });
    }
    for (const [field, micros] of [
      ["cpcBidMicros", a.cpcBidMicros],
      ["cpmBidMicros", a.cpmBidMicros],
    ] as const) {
      if (micros !== undefined && !isPositiveIntMicros(micros)) {
        errors.push({
          code: "INVALID_BID_MICROS",
          message: `${field} must be a positive int64 micros string (digits only, e.g. "1500000") — got ${String(micros)}`,
          field: `adjustments.${i}.${field}`,
        });
      }
    }
  });
  return errors;
}

/** The input argument of row `i` that a Google Ads field path (relative to the update) names. */
function rowFieldOf(i: number, fieldPath: string): string {
  if (fieldPath.startsWith("cpc_bid_micros")) return `adjustments.${i}.cpcBidMicros`;
  if (fieldPath.startsWith("cpm_bid_micros")) return `adjustments.${i}.cpmBidMicros`;
  // The operation itself or its resource name: the ad group the row names.
  return `adjustments.${i}.adGroupId`;
}

/**
 * A failed request's verdict as dry-run errors, each mapped to its input row
 * when Google says which: `rows[j]` is the input index of the request's
 * operation `j`.
 */
function googleBidVerdictErrors(
  verdict: GAdsValidationVerdict,
  rows: readonly number[]
): DryRunValidationError[] {
  if (verdict.issues && verdict.issues.length > 0) {
    return verdict.issues.map(({ field, message }) => {
      const m = /^operations\[(\d+)\](?:\.update)?\.?(.*)$/.exec(field);
      const row = m ? rows[Number(m[1])] : undefined;
      return {
        code: "GOOGLE_ADS_VALIDATION",
        message,
        ...(m && row !== undefined ? { field: rowFieldOf(row, m[2] ?? "") } : {}),
      };
    });
  }
  const messages =
    verdict.errors && verdict.errors.length > 0
      ? verdict.errors
      : ["Google Ads rejected the bid updates"];
  return messages.map((message) => ({ code: "GOOGLE_ADS_VALIDATION", message }));
}

/**
 * The input rows split into `validateOnly` requests with at most one update per
 * ad group each, rows kept in order: request `k` holds every ad group's `k`-th
 * row. Google Ads refuses two operations on one resource in one request
 * (`mutateError ID_EXISTS_IN_MULTIPLE_MUTATES`, live 2026-12-11), while the
 * write sends one request per row, so each request here must be valid on its
 * own terms. Returns each request's input row indices.
 */
export function validationRequestRows(
  adjustments: ReadonlyArray<{ adGroupId: string }>
): number[][] {
  const requests: number[][] = [];
  const seen = new Map<string, number>();
  adjustments.forEach((a, i) => {
    const k = seen.get(a.adGroupId) ?? 0;
    seen.set(a.adGroupId, k + 1);
    (requests[k] ??= []).push(i);
  });
  return requests;
}

/**
 * Effect dry run (#526). Local checks and the capacity prediction first: when
 * one refuses, nothing is sent and the result is `symbolic`. Then one GAQL
 * read of every ad group's current bids, returned as `projectedBids`; an ad
 * group not found or `REMOVED` fails the dry run (`symbolic`: Google was not
 * asked to validate). Otherwise every update operation the real call would
 * send (`bidUpdateOperation`) goes to `adGroups:mutate` with `validateOnly:
 * true`, in as few requests as hold at most one update per ad group
 * (`validationRequestRows`), and Google's verdicts together are the result
 * (`native_validator`): it would succeed only if every request passes, and
 * each error names its input row. A 400 that is not a recognisable GoogleAdsFailure, or
 * any other failure (401/403/429/5xx, network, timeout), is no verdict and the
 * dry run fails, as `gads_attach_creative`'s does. The expected effect stays
 * symbolic.
 */
async function runAdjustBidsEffectDryRun(
  input: AdjustBidsInput,
  capacityErrors: DryRunValidationError[],
  gadsService: ReturnType<typeof resolveSessionServices>["gadsService"],
  context: RequestContext
): Promise<{
  dryRun: NativeEffectDryRunResult;
  projectedBids?: NonNullable<AdjustBidsOutput["projectedBids"]>;
  projectedRows: BulkProjectedRow[];
}> {
  const { adjustments, customerId } = input;
  const expectedEffect: EffectResult = {
    effectKind: "bids_adjusted",
    summary: { entity_label: "ad_group", requested: adjustments.length },
  };
  const symbolic = (validationErrors: DryRunValidationError[]): NativeEffectDryRunResult =>
    assertGovernedEffectDryRun(
      {
        wouldSucceed: validationErrors.length === 0,
        validationErrors,
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect,
      },
      TOOL_NAME,
      DRY_RUN_PROMISES
    );

  const localErrors = [...capacityErrors, ...localBidErrors(adjustments)];
  if (localErrors.length > 0) {
    const projectedRows = adjustments.map((a, index) => ({
      index,
      entityId: a.adGroupId,
      projected: true as const,
      error:
        localErrors.find((e) => e.field?.startsWith(`adjustments.${index}.`))?.message ??
        "not read: the batch did not pass its checks",
    }));
    return { dryRun: symbolic(localErrors), projectedRows };
  }

  // basis: https://developers.google.com/google-ads/api/fields/v26/ad_group
  // (ad_group.id, name, status, cpc_bid_micros and cpm_bid_micros are selectable).
  const current = await gadsService.readAdGroupBids(
    customerId,
    adjustments.map((a) => a.adGroupId),
    context
  );
  const projectedBids: NonNullable<AdjustBidsOutput["projectedBids"]> = [];
  const projectedRows: BulkProjectedRow[] = [];
  const readErrors: DryRunValidationError[] = [];
  // The write applies rows in order, each reading the ad group afresh, so a
  // later row for the same ad group starts from what the earlier rows left:
  // carry each ad group's bids forward from row to row.
  const bidsAfter = new Map<string, { cpc?: string; cpm?: string }>();
  adjustments.forEach((a, i) => {
    const row = { index: i, entityId: a.adGroupId, projected: true as const };
    const refuse = (code: string, message: string) => {
      readErrors.push({ code, message, field: `adjustments.${i}.adGroupId` });
      projectedRows.push({ ...row, error: message });
    };
    const bids: AdGroupBids | undefined = current.get(a.adGroupId);
    if (!bids) {
      refuse(
        "AD_GROUP_NOT_FOUND",
        `Ad group ${a.adGroupId} was not found in customer ${customerId}`
      );
      return;
    }
    if (bids.status === "REMOVED") {
      refuse(
        "AD_GROUP_REMOVED",
        `Ad group ${a.adGroupId} is removed; Google Ads does not update a removed ad group`
      );
    }
    const before = bidsAfter.get(a.adGroupId) ?? {
      cpc: bids.cpcBidMicros,
      cpm: bids.cpmBidMicros,
    };
    const after = { cpc: a.cpcBidMicros ?? before.cpc, cpm: a.cpmBidMicros ?? before.cpm };
    bidsAfter.set(a.adGroupId, after);
    if (bids.status !== "REMOVED") {
      projectedRows.push({
        ...row,
        ...changedBids({ cpcBidMicros: before.cpc, cpmBidMicros: before.cpm }, a),
      });
    }
    projectedBids.push({
      adGroupId: a.adGroupId,
      ...(bids.name !== undefined ? { adGroupName: bids.name } : {}),
      ...(bids.status !== undefined ? { adGroupStatus: bids.status } : {}),
      ...(before.cpc !== undefined ? { currentCpcBidMicros: before.cpc } : {}),
      ...(before.cpm !== undefined ? { currentCpmBidMicros: before.cpm } : {}),
      ...(after.cpc !== undefined ? { projectedCpcBidMicros: after.cpc } : {}),
      ...(after.cpm !== undefined ? { projectedCpmBidMicros: after.cpm } : {}),
    });
  });
  if (readErrors.length > 0) return { dryRun: symbolic(readErrors), projectedBids, projectedRows };

  const googleErrors: DryRunValidationError[] = [];
  for (const rows of validationRequestRows(adjustments)) {
    const verdict = await gadsService.validateBidAdjustments(
      customerId,
      rows.map((i) => adjustments[i]!),
      context
    );
    if (verdict.valid) continue;
    if (verdict.googleAdsFailure !== true) {
      // basis: https://developers.google.com/google-ads/api/docs/concepts/api-structure
      // (a rejected request answers with a GoogleAdsFailure). A 400 without one
      // is not Google Ads judging the updates, so there is no verdict to report.
      throw new McpError(
        JsonRpcErrorCode.ValidationError,
        "gads_adjust_bids dry run: Google Ads answered a validateOnly request with HTTP 400 but no GoogleAdsFailure, so it gave no verdict on the bids. Nothing was changed; retry the dry run.",
        { errors: verdict.errors ?? [] }
      );
    }
    googleErrors.push(...googleBidVerdictErrors(verdict, rows));
  }
  return {
    dryRun: assertGovernedEffectDryRun(
      {
        wouldSucceed: googleErrors.length === 0,
        validationErrors: googleErrors,
        validationSource: "native_validator",
        expectedEffectSource: "symbolic",
        expectedEffect,
      },
      TOOL_NAME,
      DRY_RUN_PROMISES
    ),
    projectedBids,
    projectedRows,
  };
}

/** Micros as units of the account's currency (no symbol: the currency is not read here). */
function formatMicros(micros?: string): string {
  if (!micros) return "n/a";
  const num = Number(micros);
  if (isNaN(num)) return micros;
  return (num / 1_000_000).toFixed(2);
}

function projectedBidLines(result: AdjustBidsOutput): string {
  if (!result.projectedBids || result.projectedBids.length === 0) return "";
  const lines = result.projectedBids.map((p) => {
    const name = p.adGroupName ? ` (${p.adGroupName})` : "";
    return `  ${p.adGroupId}${name}: CPC ${formatMicros(p.currentCpcBidMicros)} -> ${formatMicros(p.projectedCpcBidMicros)}, CPM ${formatMicros(p.currentCpmBidMicros)} -> ${formatMicros(p.projectedCpmBidMicros)}`;
  });
  return `\n\nProjected bids (NOT applied; a preview only), in units of the account's currency:\n${lines.join("\n")}`;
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
          projectedBidLines(result) +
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
  const lines = result.results.map((r) => {
    if (r.success) {
      const parts: string[] = [];
      const name = r.adGroupName ? ` (${r.adGroupName})` : "";

      if (r.newCpcBidMicros !== undefined) {
        parts.push(
          `CPC ${formatMicros(r.previousCpcBidMicros)} -> ${formatMicros(r.newCpcBidMicros)}`
        );
      }

      if (r.newCpmBidMicros !== undefined) {
        parts.push(
          `CPM ${formatMicros(r.previousCpmBidMicros)} -> ${formatMicros(r.newCpmBidMicros)}`
        );
      }

      return `  + ${r.adGroupId}${name}: ${parts.join(", ")}`;
    }
    return `  x ${r.adGroupId}: ${r.error}`;
  });

  const summary = `Bid adjustments: ${result.successCount}/${result.totalRequested} succeeded, ${result.failureCount} failed`;

  return [
    {
      type: "text" as const,
      text: `${summary}\n\n${lines.join("\n")}\n\nAmounts in units of the account's currency.\nTimestamp: ${result.timestamp}`,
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
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "adjust_bids",
      operation: ["adjust_bids"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "google_ads.adjust_bids.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Single CPC adjustment",
      input: {
        customerId: "1234567890",
        adjustments: [{ adGroupId: "111222333", cpcBidMicros: "1500000" }],
      },
    },
    {
      label: "Multiple adjustments with mixed bid types",
      input: {
        customerId: "1234567890",
        adjustments: [
          { adGroupId: "111", cpcBidMicros: "2000000" },
          { adGroupId: "222", cpmBidMicros: "5000000" },
        ],
        reason: "Increase bids to improve delivery pacing",
      },
    },
  ],
  logic: adjustBidsLogic,
  responseFormatter: adjustBidsResponseFormatter,
  // adGroupName, per-item error text and Google's validation messages come from the platform.
  untrustedContent: {
    structuredPaths: [
      "$.results",
      "$.projectedRows",
      "$.projectedBids",
      "$.dryRun",
      "$.writeOutcome.evidence",
    ],
    contentBlocks: [0],
  },
};
