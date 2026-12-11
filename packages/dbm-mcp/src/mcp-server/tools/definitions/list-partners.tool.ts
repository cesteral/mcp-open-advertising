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

const TOOL_NAME = "dbm_list_partners";
const TOOL_TITLE = "List DV360 Partners";
const TOOL_DESCRIPTION = `List the DV360 partners the authenticated credentials can access, to find the partnerId for dbm_list_advertisers.

The Bid Manager API cannot list accounts, so this reads the Display & Video 360 API (\`GET /v4/partners\`), which needs the https://www.googleapis.com/auth/display-video OAuth scope besides Bid Manager's. A user with advertiser-level access only sees no partners.

Pagination is cursor-based: when \`pagination.nextCursor\` is non-null, call again with \`pageToken\` set to it.`;

export const ListPartnersInputSchema = z
  .object({
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("Partners per page (1-200; DV360's default is 100)."),
    pageToken: z
      .string()
      .min(1)
      .optional()
      .describe("Cursor from the previous page's pagination.nextCursor."),
  })
  .describe("Parameters for listing DV360 partners");

export const ListPartnersOutputSchema = z
  .object({
    partners: z
      .array(
        z.object({
          partnerId: z.string(),
          displayName: z.string().optional(),
          entityStatus: z.string().optional().describe("e.g. ENTITY_STATUS_ACTIVE"),
          currencyCode: z.string().optional().describe("The partner's ISO 4217 currency"),
        })
      )
      .describe("Partners in this page"),
    count: z.number().describe("Number of partners in this page"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("DV360 partner list result");

type ListPartnersInput = z.infer<typeof ListPartnersInputSchema>;
type ListPartnersOutput = z.infer<typeof ListPartnersOutputSchema>;

export async function listPartnersLogic(
  input: ListPartnersInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListPartnersOutput> {
  const { displayVideoService } = resolveSessionServices(sdkContext);
  const page = await displayVideoService.listPartners({
    pageSize: input.pageSize,
    pageToken: input.pageToken,
  });
  return {
    partners: page.items,
    count: page.items.length,
    pagination: buildPaginationOutput({
      nextCursor: page.nextPageToken ?? null,
      pageSize: page.items.length,
      nextPageInputKey: "pageToken",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listPartnersResponseFormatter(result: ListPartnersOutput): McpTextContent[] {
  const lines = result.partners.map(
    (p) =>
      `partnerId ${p.partnerId}${p.displayName ? ` — ${p.displayName}` : ""}` +
      `${p.entityStatus ? ` (${p.entityStatus})` : ""}${p.currencyCode ? `, ${p.currencyCode}` : ""}`
  );
  return [
    {
      type: "text" as const,
      text: `Found ${result.count} partner(s)\n${lines.join("\n")}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listPartnersTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListPartnersInputSchema,
  outputSchema: ListPartnersOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    { label: "List the partners the credentials can access", input: {} },
    {
      label: "Fetch the next page",
      input: { pageToken: "CgwI0Nj..." },
    },
  ],
  logic: listPartnersLogic,
  responseFormatter: listPartnersResponseFormatter,
  // Partner names are set by DV360 users.
  untrustedContent: {
    structuredPaths: ["$.partners"],
    contentBlocks: [0],
  },
};
