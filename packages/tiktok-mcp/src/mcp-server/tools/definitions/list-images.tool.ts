// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAccountScope,
  buildPaginationOutput,
  formatPaginationHint,
  PaginationOutputSchema,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent, SdkContext } from "@cesteral/shared";

const TOOL_NAME = "tiktok_list_images";
const TOOL_TITLE = "List TikTok Ads Images";
const TOOL_DESCRIPTION = `List the images in an ad account's Asset Library (\`/file/image/ad/search/\`).

Each image carries \`image_id\` (used to create an ad, including as the cover of a video ad), \`file_name\`, \`signature\` (MD5 of the image), size and dimensions, and a temporary \`image_url\` preview link that TikTok expires after an hour. TikTok returns only the 10,000 most recently modified images. Pass \`imageIds\` to read particular ones.`;

export const ListImagesInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    imageIds: z.array(z.string().min(1)).max(100).optional().describe("Only these images"),
    page: z.number().int().min(1).optional().default(1).describe("Page number (1-based)"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Images per page (default 20, max 100)"),
  })
  .describe("Parameters for listing TikTok Ads images");

export const ListImagesOutputSchema = z
  .object({
    images: z.array(z.record(z.string(), z.any())).describe("Images, as TikTok returns them"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Image list result");

type ListImagesInput = z.infer<typeof ListImagesInputSchema>;
type ListImagesOutput = z.infer<typeof ListImagesOutputSchema>;

export async function listImagesLogic(
  input: ListImagesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListImagesOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  const { assets: images, pageInfo } = await tiktokService.searchAssets(
    "image",
    input.imageIds,
    input.page,
    input.pageSize,
    context
  );

  return {
    images,
    pagination: buildPaginationOutput({
      nextCursor: pageInfo.page < pageInfo.total_page ? String(pageInfo.page + 1) : null,
      pageSize: images.length,
      totalCount: pageInfo.total_number,
      nextPageInputKey: "page",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listImagesResponseFormatter(result: ListImagesOutput): McpTextContent[] {
  const body = result.images.length
    ? `\n\n${JSON.stringify(result.images, null, 2)}`
    : "\n\nNo images found";
  return [
    {
      type: "text" as const,
      text: `Found ${result.images.length} images${body}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listImagesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListImagesInputSchema,
  outputSchema: ListImagesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List an account's images",
      input: { advertiserId: "1234567890", page: 1, pageSize: 100 },
    },
    {
      label: "Read one image",
      input: { advertiserId: "1234567890", imageIds: ["ad-site-i18n-sg/20270101abc"] },
    },
  ],
  logic: listImagesLogic,
  responseFormatter: listImagesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.images"],
    contentBlocks: [0],
  },
};
