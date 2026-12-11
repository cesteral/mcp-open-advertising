// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { AccountIdSchema } from "../utils/account-id.js";
import { assertAccountScope } from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "amazon_dsp_get_ad_preview";
const TOOL_TITLE = "Get AmazonDsp Ad Preview";
const TOOL_DESCRIPTION = `Get what an Amazon DSP ad (creative) will show: its type and creative content (assets, tag, landing page), read from the Unified API (\`POST /adsApi/v1/query/ads\`).

Amazon offers no rendered preview for DSP ads: the Unified API has no preview operation and the legacy \`/dsp/creatives/{id}/preview\` endpoint is no longer routed. This tool returns the ad's creative definition, not an image or HTML render.`;

const PREVIEW_NOTE =
  "Amazon offers no rendered preview for DSP ads (no Unified preview operation; the legacy /dsp preview endpoint is no longer routed). This is the ad's creative definition as Amazon stores it.";

export const GetAdPreviewInputSchema = z
  .object({
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    accountId: AccountIdSchema,
    adId: z.string().min(1).describe("The ad (creative) ID to preview"),
  })
  .describe("Parameters for getting an Amazon DSP ad preview");

export const GetAdPreviewOutputSchema = z
  .object({
    adId: z.string(),
    adType: z.string().optional().describe("AUDIO | COMPONENT | DISPLAY | THIRD_PARTY | VIDEO"),
    name: z.string().optional(),
    creative: z
      .record(z.string(), z.any())
      .optional()
      .describe("The ad's creative content (one of audioCreative, displayCreative, ...)"),
    ad: z.record(z.string(), z.any()).describe("The full Unified ad record"),
    rendered: z
      .literal(false)
      .describe("Always false: Amazon returns no rendered preview for DSP ads"),
    note: z.string(),
    timestamp: z.string().datetime(),
  })
  .describe("Ad preview result");

type GetAdPreviewInput = z.infer<typeof GetAdPreviewInputSchema>;
type GetAdPreviewOutput = z.infer<typeof GetAdPreviewOutputSchema>;

export async function getAdPreviewLogic(
  input: GetAdPreviewInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetAdPreviewOutput> {
  const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.profileId, boundProfileId, "profileId");

  const ad = (await amazonDspService.getEntity(
    "creative",
    input.accountId,
    input.adId,
    context
  )) as Record<string, unknown>;

  const creative =
    typeof ad.creative === "object" && ad.creative !== null && !Array.isArray(ad.creative)
      ? (ad.creative as Record<string, unknown>)
      : undefined;

  return {
    adId: input.adId,
    adType: typeof ad.adType === "string" ? ad.adType : undefined,
    name: typeof ad.name === "string" ? ad.name : undefined,
    creative,
    ad,
    rendered: false,
    note: PREVIEW_NOTE,
    timestamp: new Date().toISOString(),
  };
}

export function getAdPreviewResponseFormatter(result: GetAdPreviewOutput): McpTextContent[] {
  const header = [
    `Ad ${result.adId}${result.name ? ` — ${result.name}` : ""}${result.adType ? ` (${result.adType})` : ""}`,
    result.note,
  ].join("\n");
  return [
    {
      type: "text" as const,
      text: `${header}\n\nCreative:\n${JSON.stringify(result.creative ?? result.ad, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getAdPreviewTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetAdPreviewInputSchema,
  outputSchema: GetAdPreviewOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Preview an Amazon DSP ad",
      input: {
        profileId: "1234567890",
        accountId: "5550001112223",
        adId: "584567890123456",
      },
    },
  ],
  logic: getAdPreviewLogic,
  responseFormatter: getAdPreviewResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.name", "$.creative", "$.ad"],
    contentBlocks: [0],
  },
};
