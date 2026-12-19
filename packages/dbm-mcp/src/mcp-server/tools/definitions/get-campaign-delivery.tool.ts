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
import { NO_UNTRUSTED_CONTENT } from "@cesteral/shared";
import { refineDateOrder } from "../../../utils/date.js";
import { calculateCTR, calculateCPM, formatMetricValue } from "../../../utils/metrics.js";

const TOOL_NAME = "dbm_get_campaign_delivery";
const TOOL_TITLE = "Get Campaign Delivery";
const TOOL_DESCRIPTION =
  "Fetch DV360 delivery metrics (impressions, clicks, spend, conversions) for a campaign within a date range via Bid Manager API";

/**
 * Input schema
 */
export const GetCampaignDeliveryInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("DV360 Advertiser ID"),
    campaignId: z.string().min(1).describe("DV360 Campaign ID to fetch delivery metrics for"),
    startDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
      .describe("Start date in YYYY-MM-DD format"),
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
      .describe("End date in YYYY-MM-DD format"),
  })
  .superRefine(refineDateOrder("startDate", "endDate"))
  .describe("Parameters for fetching campaign delivery metrics");

/**
 * Output schema
 */
export const GetCampaignDeliveryOutputSchema = z
  .object({
    advertiserId: z.string(),
    campaignId: z.string(),
    dateRange: z.object({
      startDate: z.string(),
      endDate: z.string(),
    }),
    metrics: z.object({
      impressions: z.number(),
      clicks: z.number(),
      spend: z.number(),
      conversions: z.number(),
      revenue: z.number(),
    }),
    cleanup: QueryCleanupSchema.optional(),
    timestamp: z.string().datetime(),
  })
  .describe("Campaign delivery metrics result");

export type GetCampaignDeliveryInput = z.infer<typeof GetCampaignDeliveryInputSchema>;
export type GetCampaignDeliveryOutput = z.infer<typeof GetCampaignDeliveryOutputSchema>;

/**
 * Tool logic
 */
export async function getCampaignDeliveryLogic(
  input: GetCampaignDeliveryInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetCampaignDeliveryOutput> {
  // Resolve services for this session
  const { bidManagerService } = resolveSessionServices(sdkContext);
  // The saved query this call creates is deleted after the report is read; a failed delete is returned.
  const queryCleanup = captureQueryCleanup();

  // Fetch delivery metrics via Bid Manager API
  const metrics = await bidManagerService.getDeliveryMetrics(
    {
      advertiserId: input.advertiserId,
      campaignId: input.campaignId,
      startDate: input.startDate,
      endDate: input.endDate,
    },
    queryCleanup.options
  );

  return {
    advertiserId: input.advertiserId,
    campaignId: input.campaignId,
    dateRange: {
      startDate: input.startDate,
      endDate: input.endDate,
    },
    metrics: {
      impressions: metrics.impressions,
      clicks: metrics.clicks,
      spend: metrics.spend,
      conversions: metrics.conversions,
      revenue: metrics.revenue,
    },
    cleanup: queryCleanup.get(),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Response formatter
 *
 * Uses declarative metrics utilities for consistent calculation.
 */
export function getCampaignDeliveryResponseFormatter(
  result: GetCampaignDeliveryOutput,
  input: GetCampaignDeliveryInput
): McpTextContent[] {
  // Use declarative metrics utilities instead of inline calculations
  const ctr = calculateCTR(result.metrics.clicks, result.metrics.impressions);
  const cpm = calculateCPM(result.metrics.spend, result.metrics.impressions);

  return [
    {
      type: "text" as const,
      text: `Campaign ${input.campaignId} Delivery (${input.startDate} to ${input.endDate}):

Delivery Metrics (money in the advertiser currency):
- Impressions: ${result.metrics.impressions.toLocaleString()}
- Clicks: ${result.metrics.clicks.toLocaleString()}
- CTR: ${formatMetricValue("ctr", ctr)}
- Spend: ${result.metrics.spend.toFixed(2)}
- CPM: ${cpm.toFixed(2)}
- Conversions: ${result.metrics.conversions}
- Revenue: ${result.metrics.revenue.toFixed(2)}
`,
    },
  ];
}

/**
 * Tool definition (rich pattern)
 */
export const getCampaignDeliveryTool: ToolDefinition<
  typeof GetCampaignDeliveryInputSchema,
  typeof GetCampaignDeliveryOutputSchema
> = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetCampaignDeliveryInputSchema,
  outputSchema: GetCampaignDeliveryOutputSchema,
  // #204: ids and currency are the caller's input, the rest are numbers,
  // report dates and computed enums. No platform free text.
  untrustedContent: NO_UNTRUSTED_CONTENT,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Fetch last month's delivery for a campaign",
      input: {
        advertiserId: "1234567",
        campaignId: "9876543",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
      },
    },
    {
      label: "Fetch delivery for a short campaign burst",
      input: {
        advertiserId: "7654321",
        campaignId: "1122334",
        startDate: "2026-02-10",
        endDate: "2026-02-17",
      },
    },
    {
      label: "Fetch Q4 delivery for a large advertiser campaign",
      input: {
        advertiserId: "9988776",
        campaignId: "5544332",
        startDate: "2025-10-01",
        endDate: "2025-12-31",
      },
    },
  ],
  logic: getCampaignDeliveryLogic,
  responseFormatter: withQueryCleanupNotice(getCampaignDeliveryResponseFormatter),
};
