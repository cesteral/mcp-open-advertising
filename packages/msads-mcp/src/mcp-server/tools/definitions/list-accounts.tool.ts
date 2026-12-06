// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  buildPaginationOutput,
  formatPaginationHint,
  JsonRpcErrorCode,
  McpError,
  PaginationOutputSchema,
  type RequestContext,
  type McpTextContent,
  type SdkContext,
} from "@cesteral/shared";

const TOOL_NAME = "msads_list_accounts";
const TOOL_TITLE = "List Microsoft Ads Accounts";
const TOOL_DESCRIPTION = `List accessible Microsoft Advertising accounts for the authenticated user.

Uses the Customer Management API SearchAccounts operation, ordered by account Id so pages are stable.

Microsoft Advertising requires at least one predicate for SearchAccounts.

Returns one page (\`pageSize\`, default 100, max 1000). When \`pagination.nextCursor\` is non-null, call
again with the same predicates and \`cursor\` set to it. The cursor carries the page size, so the next
page keeps it without repeating \`pageSize\`; a \`pageSize\` that differs from the cursor's is rejected.
SearchAccounts reports no total, so a full page means there may be more: the page after the last full one
comes back empty.`;

/** SearchAccounts' maximum page size (MicrosoftDocs customer-management-service paging.md). */
const MAX_PAGE_SIZE = 1000;
const DEFAULT_PAGE_SIZE = 100;
/** Paging.Index is an xs:int (MicrosoftDocs customer-management-service paging.md). */
const MAX_PAGE_INDEX = 2_147_483_647;

/** `<page index>:<page size>`, the form `nextCursor` takes. */
const CURSOR_PATTERN = /^([1-9]\d{0,9}):([1-9]\d{0,3})$/;

function parseCursor(cursor: string): { index: number; size: number } | undefined {
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) return undefined;
  const index = Number(match[1]);
  const size = Number(match[2]);
  if (index > MAX_PAGE_INDEX || size > MAX_PAGE_SIZE) return undefined;
  return { index, size };
}

const PredicateSchema = z.object({
  Field: z
    .string()
    .min(1)
    .describe("SearchAccounts field name, e.g. UserId or AccountLifeCycleStatus"),
  Operator: z.string().min(1).describe("Predicate operator, e.g. Equals"),
  Value: z.string().min(1).describe("Predicate value"),
});

export const ListAccountsInputSchema = z
  .object({
    predicates: z
      .array(PredicateSchema)
      .min(1)
      .max(2)
      .describe(
        "One SearchAccounts predicate, or two when filtering by AccountLifeCycleStatus plus another field such as UserId"
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque pagination cursor from a previous response's `pagination.nextCursor`; it carries the page size."
      ),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(MAX_PAGE_SIZE)
      .optional()
      .describe(
        `Accounts per page (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}). Not needed with a cursor, which carries it.`
      ),
  })
  .superRefine(({ cursor, pageSize }, ctx) => {
    if (cursor === undefined) return;
    const parsed = parseCursor(cursor);
    if (!parsed) {
      ctx.addIssue({
        code: "custom",
        message: "cursor must be the pagination.nextCursor a previous page returned",
        path: ["cursor"],
      });
    } else if (pageSize !== undefined && pageSize !== parsed.size) {
      ctx.addIssue({
        code: "custom",
        message: `cursor was issued for pageSize ${parsed.size}; omit pageSize or pass ${parsed.size}`,
        path: ["pageSize"],
      });
    }
  })
  .refine(
    ({ predicates }) =>
      predicates.length === 1 ||
      predicates.some((predicate) => predicate.Field === "AccountLifeCycleStatus"),
    {
      message:
        "A second predicate is only valid when one predicate uses Field='AccountLifeCycleStatus'",
      path: ["predicates"],
    }
  )
  .describe("Parameters for listing Microsoft Ads accounts");

export const ListAccountsOutputSchema = z
  .object({
    accounts: z.array(z.record(z.string(), z.any())),
    count: z.number(),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Account list result");

type ListAccountsInput = z.infer<typeof ListAccountsInputSchema>;
type ListAccountsOutput = z.infer<typeof ListAccountsOutputSchema>;

export async function listAccountsLogic(
  input: ListAccountsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListAccountsOutput> {
  const { msadsCustomerService } = resolveSessionServices(sdkContext);

  // The cursor is the zero-based SearchAccounts page index and the page size it
  // was issued for; absent is the first page. The schema has already checked it.
  const fromCursor = input.cursor === undefined ? undefined : parseCursor(input.cursor);
  if (input.cursor !== undefined && !fromCursor) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "cursor must be the pagination.nextCursor a previous page returned"
    );
  }
  const pageIndex = fromCursor?.index ?? 0;
  const pageSize = fromCursor?.size ?? input.pageSize ?? DEFAULT_PAGE_SIZE;

  const result = (await msadsCustomerService.executeReadOperation(
    "/Accounts/Search",
    {
      Predicates: input.predicates,
      // A fixed order keeps pages from overlapping or skipping accounts.
      Ordering: [{ Field: "Id", Order: "Ascending" }],
      PageInfo: { Index: pageIndex, Size: pageSize },
    },
    context
  )) as Record<string, unknown>;

  const accounts = (result.Accounts as Record<string, unknown>[]) ?? [];

  return {
    accounts,
    count: accounts.length,
    // No total in the response: only a full page can be followed by another.
    pagination: buildPaginationOutput({
      nextCursor:
        accounts.length === pageSize && pageIndex < MAX_PAGE_INDEX
          ? `${pageIndex + 1}:${pageSize}`
          : null,
      pageSize: accounts.length,
      nextPageInputKey: "cursor",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listAccountsResponseFormatter(result: ListAccountsOutput): McpTextContent[] {
  const summary = `Found ${result.count} accounts`;
  const accounts =
    result.accounts.length > 0
      ? `\n\n${JSON.stringify(result.accounts, null, 2)}`
      : "\n\nNo accounts found";

  return [
    {
      type: "text" as const,
      text: `${summary}${accounts}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listAccountsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListAccountsInputSchema,
  outputSchema: ListAccountsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List accounts for a user",
      input: {
        predicates: [{ Field: "UserId", Operator: "Equals", Value: "123456" }],
      },
    },
    {
      label: "Next page of a customer's accounts",
      input: {
        predicates: [{ Field: "CustomerId", Operator: "Equals", Value: "987654" }],
        cursor: "1:100",
      },
    },
  ],
  logic: listAccountsLogic,
  responseFormatter: listAccountsResponseFormatter,
  // accounts are raw account records (names, numbers), printed in block 0.
  // Lists the accounts the grant reaches, so it runs before one is chosen (#447).
  accountFree: true,
  untrustedContent: {
    structuredPaths: ["$.accounts"],
    contentBlocks: [0],
  },
};
