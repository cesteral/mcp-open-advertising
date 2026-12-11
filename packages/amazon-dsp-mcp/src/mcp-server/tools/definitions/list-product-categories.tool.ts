// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  PaginationOutputSchema,
  assertAccountScope,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "amazon_dsp_list_product_categories";
const TOOL_TITLE = "List AmazonDsp Product Categories";
const TOOL_DESCRIPTION = `List Amazon's advertised-product category taxonomy (\`POST /dsp/v1/advertisedProductCategories/list\`).

Amazon requires \`advertisedProductCategoryIds\` on every line item (ad group) it creates: pass category \`id\`s from this list. Prefer a subcategory (one with a \`parentId\`); a top-level category is not accepted on a line item.

The taxonomy is Amazon's, the same for every advertiser; the call is scoped by the session's profile only. Pagination is cursor-based: when \`pagination.nextCursor\` is non-null, call again with \`nextToken\` set to it. Amazon accepts no filter, so page through the list (up to 1000 per page) to find a category by name.`;

export const ListProductCategoriesInputSchema = z
  .object({
    profileId: z.string().min(1).describe("Amazon Ads profile ID bound to this session"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Amazon's maxResults (1-1000, default 100)."),
    nextToken: z
      .string()
      .min(1)
      .optional()
      .describe("Cursor from the previous page's pagination.nextCursor."),
  })
  .describe("Parameters for listing Amazon DSP advertised-product categories");

export const ListProductCategoriesOutputSchema = z
  .object({
    categories: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string().optional(),
            parentId: z.string().nullable().optional(),
          })
          .passthrough()
      )
      .describe("Categories sorted by id; `parentId` is absent on a top-level category"),
    count: z.number().describe("Number of categories returned in this page"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Advertised-product category list result");

type ListProductCategoriesInput = z.infer<typeof ListProductCategoriesInputSchema>;
type ListProductCategoriesOutput = z.infer<typeof ListProductCategoriesOutputSchema>;

export async function listProductCategoriesLogic(
  input: ListProductCategoriesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListProductCategoriesOutput> {
  const { amazonDspService, boundProfileId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.profileId, boundProfileId, "profileId");

  const page = await amazonDspService.listProductCategories(
    { maxResults: input.pageSize, nextToken: input.nextToken },
    context
  );

  return {
    categories: page.categories as ListProductCategoriesOutput["categories"],
    count: page.categories.length,
    pagination: buildPaginationOutput({
      nextCursor: page.nextToken ?? null,
      pageSize: page.categories.length,
      nextPageInputKey: "nextToken",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listProductCategoriesResponseFormatter(
  result: ListProductCategoriesOutput
): McpTextContent[] {
  const lines = result.categories.map(
    (c) =>
      `${c.id} — ${c.name ?? "(no name)"}${c.parentId ? ` (parent ${c.parentId})` : " (top level)"}`
  );
  const body = lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
  return [
    {
      type: "text" as const,
      text: `Found ${result.count} product categor${result.count === 1 ? "y" : "ies"}${body}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listProductCategoriesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListProductCategoriesInputSchema,
  outputSchema: ListProductCategoriesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "First page of the category taxonomy",
      input: { profileId: "1234567890", pageSize: 1000 },
    },
    {
      label: "Fetch the next page",
      input: { profileId: "1234567890", pageSize: 1000, nextToken: "eyJwYWdlIjoyfQ==" },
    },
  ],
  logic: listProductCategoriesLogic,
  responseFormatter: listProductCategoriesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.categories"],
    contentBlocks: [0],
  },
};
