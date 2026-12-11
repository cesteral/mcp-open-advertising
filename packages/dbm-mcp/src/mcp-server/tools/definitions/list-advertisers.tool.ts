// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent, SdkContext } from "@cesteral/shared";

const TOOL_NAME = "dbm_list_advertisers";
const TOOL_TITLE = "List DV360 Advertisers";
const TOOL_DESCRIPTION = `List the DV360 advertisers under a partner, to find the advertiserId the reporting tools take. Get partner IDs from dbm_list_partners.

The Bid Manager API cannot list accounts, so this reads the Display & Video 360 API (\`GET /v4/advertisers?partnerId=...\`), which needs the https://www.googleapis.com/auth/display-video OAuth scope besides Bid Manager's. Each advertiser carries its currencyCode: the currency of every advertiser-currency cost metric.

Pagination is cursor-based: when \`pagination.nextCursor\` is non-null, call again with \`pageToken\` set to it.`;

export const ListAdvertisersInputSchema = z
  .object({
    partnerId: z
      .string()
      .regex(/^\d+$/, "partnerId must be a numeric DV360 partner ID")
      .describe("DV360 partner ID whose advertisers to list"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("Advertisers per page (1-200; DV360's default is 100)."),
    pageToken: z
      .string()
      .min(1)
      .optional()
      .describe("Cursor from the previous page's pagination.nextCursor."),
  })
  .describe("Parameters for listing DV360 advertisers under a partner");

export const ListAdvertisersOutputSchema = z
  .object({
    partnerId: z.string(),
    advertisers: z
      .array(
        z.object({
          advertiserId: z.string(),
          partnerId: z.string(),
          displayName: z.string().optional(),
          entityStatus: z.string().optional().describe("e.g. ENTITY_STATUS_ACTIVE"),
          currencyCode: z.string().optional().describe("The advertiser's ISO 4217 currency"),
        })
      )
      .describe("Advertisers in this page"),
    count: z.number().describe("Number of advertisers in this page"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("DV360 advertiser list result");

type ListAdvertisersInput = z.infer<typeof ListAdvertisersInputSchema>;
type ListAdvertisersOutput = z.infer<typeof ListAdvertisersOutputSchema>;

export async function listAdvertisersLogic(
  input: ListAdvertisersInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListAdvertisersOutput> {
  const { displayVideoService } = resolveSessionServices(sdkContext);
  const page = await displayVideoService.listAdvertisers(input.partnerId, {
    pageSize: input.pageSize,
    pageToken: input.pageToken,
  });
  return {
    partnerId: input.partnerId,
    advertisers: page.items,
    count: page.items.length,
    pagination: buildPaginationOutput({
      nextCursor: page.nextPageToken ?? null,
      pageSize: page.items.length,
      nextPageInputKey: "pageToken",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listAdvertisersResponseFormatter(result: ListAdvertisersOutput): McpTextContent[] {
  const lines = result.advertisers.map(
    (a) =>
      `advertiserId ${a.advertiserId}${a.displayName ? ` — ${a.displayName}` : ""}` +
      `${a.entityStatus ? ` (${a.entityStatus})` : ""}${a.currencyCode ? `, ${a.currencyCode}` : ""}`
  );
  return [
    {
      type: "text" as const,
      text: `Found ${result.count} advertiser(s) under partner ${result.partnerId}\n${lines.join("\n")}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listAdvertisersTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListAdvertisersInputSchema,
  outputSchema: ListAdvertisersOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    { label: "List a partner's advertisers", input: { partnerId: "123456789" } },
    {
      label: "Fetch the next page",
      input: { partnerId: "123456789", pageToken: "CgwI0Nj..." },
    },
  ],
  logic: listAdvertisersLogic,
  responseFormatter: listAdvertisersResponseFormatter,
  // Advertiser names are set by DV360 users.
  untrustedContent: {
    structuredPaths: ["$.advertisers"],
    contentBlocks: [0],
  },
};
