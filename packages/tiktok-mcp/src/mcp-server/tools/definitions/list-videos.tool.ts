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

const TOOL_NAME = "tiktok_list_videos";
const TOOL_TITLE = "List TikTok Ads Videos";
const TOOL_DESCRIPTION = `List the videos in an ad account's Asset Library (\`/file/video/ad/search/\`).

Each video carries \`video_id\` (used to create an ad), \`file_name\`, \`signature\` (MD5 of the file), size and duration, and temporary \`preview_url\` / \`video_cover_url\` links that TikTok expires after six hours. TikTok returns only the 10,000 most recently modified videos. Pass \`videoIds\` to read particular ones; TikTok ignores an id whose video cannot be used in ads.`;

export const ListVideosInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    videoIds: z.array(z.string().min(1)).max(100).optional().describe("Only these videos"),
    page: z.number().int().min(1).optional().default(1).describe("Page number (1-based)"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Videos per page (default 20, max 100)"),
  })
  .describe("Parameters for listing TikTok Ads videos");

export const ListVideosOutputSchema = z
  .object({
    videos: z.array(z.record(z.string(), z.any())).describe("Videos, as TikTok returns them"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Video list result");

type ListVideosInput = z.infer<typeof ListVideosInputSchema>;
type ListVideosOutput = z.infer<typeof ListVideosOutputSchema>;

export async function listVideosLogic(
  input: ListVideosInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListVideosOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  const { assets: videos, pageInfo } = await tiktokService.searchAssets(
    "video",
    input.videoIds,
    input.page,
    input.pageSize,
    context
  );

  return {
    videos,
    pagination: buildPaginationOutput({
      nextCursor: pageInfo.page < pageInfo.total_page ? String(pageInfo.page + 1) : null,
      pageSize: videos.length,
      totalCount: pageInfo.total_number,
      nextPageInputKey: "page",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listVideosResponseFormatter(result: ListVideosOutput): McpTextContent[] {
  const body = result.videos.length
    ? `\n\n${JSON.stringify(result.videos, null, 2)}`
    : "\n\nNo videos found";
  return [
    {
      type: "text" as const,
      text: `Found ${result.videos.length} videos${body}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listVideosTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListVideosInputSchema,
  outputSchema: ListVideosOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List an account's videos",
      input: { advertiserId: "1234567890", page: 1, pageSize: 100 },
    },
    {
      label: "Read one video",
      input: { advertiserId: "1234567890", videoIds: ["v070331c0000bup3cb66kkoqaktb5psg"] },
    },
  ],
  logic: listVideosLogic,
  responseFormatter: listVideosResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.videos"],
    contentBlocks: [0],
  },
};
