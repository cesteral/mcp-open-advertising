// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertAccountScope } from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "tiktok_get_audience_estimate";
const TOOL_TITLE = "TikTok Audience Size Estimate";
const TOOL_DESCRIPTION = `Get an estimated audience size for a TikTok targeting configuration.

Use this to validate and tune targeting before creating ad groups.
Returns estimated reach and audience size ranges.

\`objectiveType\` is required: TikTok answers a request without it with "objective_type: Missing data for
required field" (seen live). It is sent as \`objective_type\`, with the optional \`placements\` and
\`promotionType\` (\`promotion_type\`), beside the \`targetingConfig\` fields in one request body. The SDK carries
no request schema for this endpoint, so the other fields it may require for an objective (for example
\`optimization_goal\`) go in \`targetingConfig\`; read TikTok's error message for the one it names.

**Example targeting config:**
\`\`\`json
{
  "age": ["AGE_18_24", "AGE_25_34"],
  "gender": ["GENDER_FEMALE"],
  "location_ids": ["JP"],
  "interest_category_ids": ["123456789"]
}
\`\`\``;

export const GetAudienceEstimateInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    objectiveType: z
      .string()
      .min(1)
      .describe("Campaign objective (required by TikTok), e.g. TRAFFIC, REACH or APP_PROMOTION"),
    placements: z
      .array(z.string())
      .optional()
      .describe("Placements, e.g. ['PLACEMENT_TIKTOK'] (sent as `placements`)"),
    promotionType: z
      .string()
      .optional()
      .describe("Promotion type for the objective (sent as `promotion_type`)"),
    targetingConfig: z
      .record(z.string(), z.any())
      .describe(
        "Targeting specification object with demographic and interest criteria; its fields are merged into the request body, and objectiveType / placements / promotionType win over same-named keys"
      ),
  })
  .describe("Parameters for getting a TikTok audience size estimate");

export const GetAudienceEstimateOutputSchema = z
  .object({
    estimate: z.record(z.string(), z.any()).describe("Audience size estimate data from TikTok"),
    timestamp: z.string().datetime(),
  })
  .describe("Audience estimate result");

type GetAudienceEstimateInput = z.infer<typeof GetAudienceEstimateInputSchema>;
type GetAudienceEstimateOutput = z.infer<typeof GetAudienceEstimateOutputSchema>;

export async function getAudienceEstimateLogic(
  input: GetAudienceEstimateInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetAudienceEstimateOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  const estimate = await tiktokService.getAudienceEstimate(
    {
      ...input.targetingConfig,
      objective_type: input.objectiveType,
      ...(input.placements ? { placements: input.placements } : {}),
      ...(input.promotionType ? { promotion_type: input.promotionType } : {}),
    },
    context
  );

  return {
    estimate: estimate as Record<string, unknown>,
    timestamp: new Date().toISOString(),
  };
}

export function getAudienceEstimateResponseFormatter(
  result: GetAudienceEstimateOutput
): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Audience size estimate:\n${JSON.stringify(result.estimate, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getAudienceEstimateTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetAudienceEstimateInputSchema,
  outputSchema: GetAudienceEstimateOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Estimate audience for age and gender targeting",
      input: {
        advertiserId: "1234567890",
        objectiveType: "TRAFFIC",
        placements: ["PLACEMENT_TIKTOK"],
        targetingConfig: {
          age: ["AGE_18_24", "AGE_25_34"],
          gender: ["GENDER_FEMALE"],
          location_ids: ["US"],
        },
      },
    },
    {
      label: "Estimate audience with interest targeting",
      input: {
        advertiserId: "1234567890",
        objectiveType: "REACH",
        targetingConfig: {
          age: ["AGE_25_34"],
          location_ids: ["GB"],
          interest_category_ids: ["123456789", "987654321"],
        },
      },
    },
  ],
  logic: getAudienceEstimateLogic,
  responseFormatter: getAudienceEstimateResponseFormatter,
  // Mostly numeric, but an open record filled from a raw platform response.
  untrustedContent: {
    structuredPaths: ["$.estimate"],
    contentBlocks: [0],
  },
};
