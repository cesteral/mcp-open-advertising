// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import {
  captureQueryCleanup,
  QueryCleanupSchema,
  withQueryCleanupNotice,
} from "../utils/query-cleanup.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, ToolDefinition } from "@cesteral/shared";
import {
  NO_UNTRUSTED_CONTENT,
  UNKNOWN_CURRENCY,
  PACING_STATUS_VALUES,
  PACING_WARNING_CODES,
  PACING_STATUS_GUIDANCE,
  PACING_STATUS_MARKER,
  formatPacingWarnings,
  isIsoCalendarDate,
} from "@cesteral/shared";
import { refineDateOrder } from "../../../utils/date.js";

const TOOL_NAME = "dbm_get_pacing_status";
const TOOL_TITLE = "Get Pacing Status";
const TOOL_DESCRIPTION =
  "Get pacing status for a campaign (actual vs expected delivery) from Bid Manager report data, which lags real time by hours. Requires budget and flight dates as inputs; amounts are in the caller's currency. " +
  PACING_STATUS_GUIDANCE;

/**
 * Input schema
 */
export const GetPacingStatusInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("DV360 Advertiser ID"),
    campaignId: z.string().min(1).describe("The campaign ID to check pacing for"),
    budgetTotal: z.number().min(0).describe("Total campaign budget in advertiser currency"),
    flightStartDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
      .refine(isIsoCalendarDate, "Date must be a real calendar day")
      .describe("Campaign flight start date (YYYY-MM-DD)"),
    flightEndDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
      .refine(isIsoCalendarDate, "Date must be a real calendar day")
      .describe("Campaign flight end date (YYYY-MM-DD)"),
    // Never default to USD: amounts are in the advertiser's currency, which the
    // caller may not state. Same rule as the shared pacing factory's
    // `currencyOptional` (gads, tiktok).
    currency: z
      .string()
      .optional()
      .describe(
        `ISO 4217 currency code of the budget (the advertiser currency). Optional: when omitted the result's currency is ${UNKNOWN_CURRENCY} (unknown) and amounts print without a code`
      ),
  })
  .superRefine(refineDateOrder("flightStartDate", "flightEndDate"))
  .describe("Parameters for checking campaign pacing status");

/**
 * Output schema
 */
export const GetPacingStatusOutputSchema = z
  .object({
    advertiserId: z.string(),
    campaignId: z.string(),
    budget: z.object({
      total: z.number(),
      spent: z.number(),
      remaining: z.number(),
      currency: z.string(),
    }),
    flight: z.object({
      startDate: z.string(),
      endDate: z.string(),
      daysElapsed: z.number(),
      daysRemaining: z.number(),
      totalDays: z.number(),
    }),
    pacing: z.object({
      expectedSpendPercent: z.number(),
      actualSpendPercent: z.number(),
      pacingRatio: z.number().describe("actual / expected (1.0 = on pace)"),
      status: z.enum(PACING_STATUS_VALUES),
      projectedEndSpend: z.number(),
    }),
    cleanup: QueryCleanupSchema.optional(),
    warnings: z
      .array(z.object({ code: z.enum(PACING_WARNING_CODES), message: z.string() }))
      .describe("Conditions to check before acting on the status. Empty when there are none."),
    timestamp: z.string().datetime(),
  })
  .describe("Campaign pacing status result");

export type GetPacingStatusInput = z.infer<typeof GetPacingStatusInputSchema>;
export type GetPacingStatusOutput = z.infer<typeof GetPacingStatusOutputSchema>;

/**
 * Tool logic
 */
export async function getPacingStatusLogic(
  input: GetPacingStatusInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetPacingStatusOutput> {
  // Resolve services for this session
  const { bidManagerService } = resolveSessionServices(sdkContext);
  // The saved query this call creates is deleted after the report is read; a failed delete is returned.
  const queryCleanup = captureQueryCleanup();

  // Get pacing status from Bid Manager API
  const pacingStatus = await bidManagerService.getPacingStatus(
    {
      advertiserId: input.advertiserId,
      campaignId: input.campaignId,
      budgetTotal: input.budgetTotal,
      flightStartDate: input.flightStartDate,
      flightEndDate: input.flightEndDate,
    },
    queryCleanup.options
  );

  return {
    advertiserId: input.advertiserId,
    campaignId: input.campaignId,
    budget: {
      total: input.budgetTotal,
      spent: pacingStatus.spendToDate,
      remaining: Math.max(0, input.budgetTotal - pacingStatus.spendToDate),
      currency: input.currency ?? UNKNOWN_CURRENCY,
    },
    flight: {
      startDate: input.flightStartDate,
      endDate: input.flightEndDate,
      daysElapsed: pacingStatus.daysElapsed,
      daysRemaining: pacingStatus.daysRemaining,
      totalDays: pacingStatus.totalDays,
    },
    pacing: {
      expectedSpendPercent: pacingStatus.expectedDeliveryPercent,
      actualSpendPercent: pacingStatus.actualDeliveryPercent,
      pacingRatio: pacingStatus.pacingRatio,
      status: pacingStatus.status,
      projectedEndSpend: pacingStatus.projectedEndSpend,
    },
    cleanup: queryCleanup.get(),
    warnings: pacingStatus.warnings,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Response formatter
 */
export function getPacingStatusResponseFormatter(
  result: GetPacingStatusOutput,
  _input: GetPacingStatusInput
): McpTextContent[] {
  const statusEmoji = PACING_STATUS_MARKER[result.pacing.status];
  // Amounts are in the caller's `currency` (advertiser currency), not always
  // dollars: print the ISO code rather than a hard-coded "$" (as ttd-mcp does),
  // and no code at all when it is unknown.
  const money = (amount: string) =>
    result.budget.currency === UNKNOWN_CURRENCY ? amount : `${amount} ${result.budget.currency}`;

  return [
    {
      type: "text" as const,
      text: `Campaign "${result.campaignId}" Pacing Status:

${statusEmoji} Status: ${result.pacing.status}

Budget:
• Total: ${money(result.budget.total.toLocaleString())}
• Spent: ${money(result.budget.spent.toLocaleString())} (${result.pacing.actualSpendPercent.toFixed(1)}%)
• Remaining: ${money(result.budget.remaining.toLocaleString())}

Flight:
• ${result.flight.startDate} to ${result.flight.endDate}
• Days: ${result.flight.daysElapsed} elapsed / ${result.flight.totalDays} total
• Days Remaining: ${result.flight.daysRemaining}

Pacing Analysis:
• Expected Spend: ${result.pacing.expectedSpendPercent.toFixed(1)}%
• Actual Spend: ${result.pacing.actualSpendPercent.toFixed(1)}%
• Pacing Ratio: ${result.pacing.pacingRatio.toFixed(2)}x
• Projected End Spend: ${money(result.pacing.projectedEndSpend.toFixed(2))}${formatPacingWarnings(result.warnings)}`,
    },
  ];
}

/**
 * Tool definition (rich pattern)
 */
export const getPacingStatusTool: ToolDefinition<
  typeof GetPacingStatusInputSchema,
  typeof GetPacingStatusOutputSchema
> = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetPacingStatusInputSchema,
  outputSchema: GetPacingStatusOutputSchema,
  // #204: ids and currency are the caller's input, the rest are numbers,
  // report dates and computed enums. No platform free text.
  untrustedContent: NO_UNTRUSTED_CONTENT,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Check pacing for a standard monthly campaign",
      input: {
        advertiserId: "1234567",
        campaignId: "9876543",
        budgetTotal: 50000,
        flightStartDate: "2026-02-01",
        flightEndDate: "2026-02-28",
        currency: "USD",
      },
    },
    {
      label: "Check pacing for a short-burst campaign in GBP",
      input: {
        advertiserId: "7654321",
        campaignId: "1122334",
        budgetTotal: 10000,
        flightStartDate: "2026-02-15",
        flightEndDate: "2026-02-21",
        currency: "GBP",
      },
    },
    {
      label: "Check pacing for a Q1 brand awareness campaign (currency not stated)",
      input: {
        advertiserId: "9988776",
        campaignId: "5544332",
        budgetTotal: 250000,
        flightStartDate: "2026-01-01",
        flightEndDate: "2026-03-31",
      },
    },
  ],
  logic: getPacingStatusLogic,
  responseFormatter: withQueryCleanupNotice(getPacingStatusResponseFormatter),
};
