// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import { buildSnapshotParents } from "@cesteral/shared";

const TOOL_NAME = "dv360_get_delivery_estimate";
const TOOL_TITLE = "Get DV360 Delivery Estimate";
const TOOL_DESCRIPTION = `Get delivery and targeting information for an existing DV360 line item, for campaign planning.

Fetches the line item's configuration (budget, pacing, bid strategy, flight) and a summary of its
assigned targeting: the total count and, per targeting type, a count plus up to 3 sample options.
A line item can carry hundreds of options, so they are not all inlined; use
dv360_list_assigned_targeting for the full list of one type. This is configuration context, not a volume forecast — DV360's API exposes no
advertiser-level default line item or delivery forecast to read here.`;

export const GetDeliveryEstimateInputSchema = z
  .object({
    advertiserId: z.string().describe("DV360 Advertiser ID"),
    lineItemId: z
      .string()
      .min(1)
      .describe("Existing Line Item ID to get targeting/delivery info for"),
  })
  .describe("Parameters for getting a DV360 delivery estimate");

export const GetDeliveryEstimateOutputSchema = z
  .object({
    estimate: z
      .record(z.string(), z.any())
      .describe("Delivery estimate data including targeting and configuration"),
    parents: z
      .array(
        z.object({
          kind: z.enum(["campaign", "insertion_order"]),
          id: z.string(),
          name: z.string().optional(),
        })
      )
      .optional()
      .describe(
        "The line item's campaign and insertion order, from its campaignId / insertionOrderId. Absent when the line item names neither (unknown, not none)."
      ),
    timestamp: z.string().datetime(),
  })
  .describe("Delivery estimate result");

type GetDeliveryEstimateInput = z.infer<typeof GetDeliveryEstimateInputSchema>;
type GetDeliveryEstimateOutput = z.infer<typeof GetDeliveryEstimateOutputSchema>;

/** Sample options kept per targeting type in the summary. */
const TARGETING_SAMPLE_SIZE = 3;

/**
 * Bounds the raw `lineItems:bulkListAssignedTargetingOptions` response (one entry per assigned
 * option, 147 options measured at 63 KB) to a per-targeting-type summary.
 * Entries are `{ lineItemId, assignedTargetingOption }`; a bare option is accepted too.
 */
export function summarizeAssignedTargeting(raw: unknown): Record<string, unknown> {
  const response = (raw ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(response.lineItemAssignedTargetingOptions)
    ? (response.lineItemAssignedTargetingOptions as Array<Record<string, unknown>>)
    : [];
  const byTargetingType: Record<string, { count: number; sample: unknown[] }> = {};
  for (const entry of entries) {
    const option = (entry?.assignedTargetingOption ?? entry) as Record<string, unknown>;
    const type = typeof option?.targetingType === "string" ? option.targetingType : "UNKNOWN";
    const group = (byTargetingType[type] ??= { count: 0, sample: [] });
    group.count++;
    if (group.sample.length < TARGETING_SAMPLE_SIZE) group.sample.push(option);
  }
  return {
    totalCount: entries.length,
    hasMore: typeof response.nextPageToken === "string" && response.nextPageToken !== "",
    sampleSize: TARGETING_SAMPLE_SIZE,
    byTargetingType,
  };
}

export async function getDeliveryEstimateLogic(
  input: GetDeliveryEstimateInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetDeliveryEstimateOutput> {
  const { dv360Service } = resolveSessionServices(sdkContext);

  const rawEstimate = await dv360Service.getDeliveryEstimate(
    input.advertiserId,
    input.lineItemId,
    context
  );
  const estimate: Record<string, unknown> = {
    ...rawEstimate,
    assignedTargetingOptions: summarizeAssignedTargeting(rawEstimate.assignedTargetingOptions),
  };

  const lineItem = (estimate.lineItem ?? {}) as Record<string, unknown>;
  const parents = buildSnapshotParents([
    { kind: "campaign", id: lineItem.campaignId },
    { kind: "insertion_order", id: lineItem.insertionOrderId },
  ]);

  return {
    estimate,
    ...(parents ? { parents } : {}),
    timestamp: new Date().toISOString(),
  };
}

export function getDeliveryEstimateResponseFormatter(
  result: GetDeliveryEstimateOutput
): McpTextContent[] {
  const header = "DV360 Line Item Delivery Info";

  return [
    {
      type: "text" as const,
      text: `${header}\n\n${JSON.stringify(result.estimate, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getDeliveryEstimateTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetDeliveryEstimateInputSchema,
  outputSchema: GetDeliveryEstimateOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Get delivery info for an existing line item",
      input: {
        advertiserId: "1234567890",
        lineItemId: "9876543210",
      },
    },
  ],
  logic: getDeliveryEstimateLogic,
  responseFormatter: getDeliveryEstimateResponseFormatter,
  untrustedContent: { structuredPaths: ["$.estimate"], contentBlocks: [0] },
};
