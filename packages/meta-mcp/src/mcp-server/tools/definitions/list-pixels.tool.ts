// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "meta_list_pixels";
const TOOL_TITLE = "List Meta Pixels";
const TOOL_DESCRIPTION = `List an ad account's Meta Pixels, to check whether conversion tracking is set up and when each pixel last fired.`;

export const PIXEL_DEFAULT_FIELDS = [
  "id",
  "name",
  "creation_time",
  "last_fired_time",
  "is_unavailable",
  "enable_automatic_matching",
  "first_party_cookie_status",
] as const;

export const ListPixelsInputSchema = z
  .object({
    adAccountId: z.string().describe("Ad Account ID (with or without act_ prefix)"),
    limit: z.number().int().min(1).max(100).optional().describe("Pixels per page"),
    after: z.string().optional().describe("Cursor for next page of results"),
  })
  .describe("Parameters for listing pixels");

export const ListPixelsOutputSchema = z
  .object({
    pixels: z.array(z.record(z.string(), z.any())).describe("Pixels as Meta returned them"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Pixel list result");

type ListPixelsInput = z.infer<typeof ListPixelsInputSchema>;
type ListPixelsOutput = z.infer<typeof ListPixelsOutputSchema>;

export async function listPixelsLogic(
  input: ListPixelsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListPixelsOutput> {
  const { metaService } = resolveSessionServices(sdkContext);

  const result = await metaService.listPixels(
    input.adAccountId,
    PIXEL_DEFAULT_FIELDS,
    input.limit,
    input.after,
    context
  );

  const pagination = buildPaginationOutput({
    nextCursor: result.nextCursor,
    pageSize: result.rows.length,
    nextPageInputKey: "after",
  });

  return {
    pixels: result.rows,
    pagination: { ...pagination, hasMore: pagination.hasMore || result.moreWithoutCursor },
    timestamp: new Date().toISOString(),
  };
}

/** One line on what Meta says about a pixel. */
function pixelStatus(pixel: Record<string, unknown>): string {
  const parts: string[] = [];
  if (pixel.is_unavailable === true) parts.push("unavailable: Meta marks it is_unavailable");
  parts.push(
    pixel.last_fired_time
      ? `last fired ${String(pixel.last_fired_time)}`
      : "no last_fired_time reported (not known to have fired)"
  );
  return `- ${String(pixel.name ?? "unnamed")} (${String(pixel.id ?? "no id")}): ${parts.join("; ")}`;
}

export function listPixelsResponseFormatter(
  result: ListPixelsOutput,
  input?: ListPixelsInput
): McpTextContent[] {
  const { pixels, pagination } = result;
  const more = !pagination.hasMore
    ? ""
    : pagination.nextCursor === null
      ? "\n\nMore results may exist: Meta linked a next page but gave no cursor."
      : formatPaginationHint(pagination);
  let body: string;
  if (pixels.length > 0) {
    body = `Found ${pixels.length} pixel(s)\n${pixels
      .map(pixelStatus)
      .join(
        "\n"
      )}\n\nA recent firing does not show that a campaign optimises for or attributes to that pixel.${more}\n\n${JSON.stringify(pixels, null, 2)}`;
  } else if (input?.after || pagination.hasMore) {
    body = `No pixels on this page${more}`;
  } else {
    body = "Meta returned no pixel for this ad account";
  }

  return [{ type: "text" as const, text: `${body}\n\nTimestamp: ${result.timestamp}` }];
}

export const listPixelsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListPixelsInputSchema,
  outputSchema: ListPixelsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Check an ad account's pixels",
      input: { adAccountId: "act_123456789" },
    },
  ],
  logic: listPixelsLogic,
  responseFormatter: listPixelsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.pixels"],
    contentBlocks: [0],
  },
};
