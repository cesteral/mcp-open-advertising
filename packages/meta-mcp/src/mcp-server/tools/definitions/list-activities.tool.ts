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

const TOOL_NAME = "meta_list_activities";
const TOOL_TITLE = "List Meta Account Change History";
const TOOL_DESCRIPTION = `Who changed what, and when, in an ad account; last 7 days by default. Amounts in extra_data are unconverted, as Meta reports them.`;

const ACTIVITY_FIELDS = [
  "event_time",
  "event_type",
  "translated_event_type",
  "object_id",
  "object_name",
  "object_type",
  "actor_id",
  "actor_name",
  "application_name",
  "extra_data",
] as const;

/** `adaccountactivities_category_enum_param` in Meta's generated specs. */
export const ACTIVITY_CATEGORIES = [
  "ACCOUNT",
  "AD",
  "AD_KEYWORDS",
  "AD_SET",
  "AUDIENCE",
  "BID",
  "BUDGET",
  "CAMPAIGN",
  "DATE",
  "STATUS",
  "TARGETING",
] as const;

const WEEK_MS = 7 * 86_400_000;
const time = z.string().datetime({ offset: true });

export const ListActivitiesInputSchema = z
  .object({
    adAccountId: z.string().describe("Ad Account ID (with or without act_ prefix)"),
    since: time.optional().describe("ISO 8601 with offset; default until minus 7 days"),
    until: time.optional().describe("ISO 8601 with offset; default now"),
    category: z.enum(ACTIVITY_CATEGORIES).optional().describe("Kind of change"),
    objectId: z.string().optional().describe("Object to filter on (Meta's oid)"),
    businessId: z.string().optional().describe("Owning business; Meta may require it"),
    limit: z.number().int().min(1).max(100).optional().describe("Entries per page"),
    after: z.string().optional().describe("Cursor; repeat since and until"),
  })
  .superRefine((input, ctx) => {
    if (input.after && !(input.since && input.until)) {
      ctx.addIssue({
        code: "custom",
        path: ["after"],
        message: "Pass since and until as the first page reported them, with after",
      });
    }
    // Against the end that will be sent: now, when until is omitted.
    const end = input.until ? Date.parse(input.until) : Date.now();
    if (input.since && Date.parse(input.since) > end) {
      ctx.addIssue({
        code: "custom",
        path: ["since"],
        message: "since is later than until (default: now)",
      });
    }
  })
  .describe("Parameters for listing account activity");

export const ListActivitiesOutputSchema = z
  .object({
    activities: z
      .array(z.record(z.string(), z.any()))
      .describe("extra_data is parsed when it is JSON"),
    window: z.object({ since: z.string(), until: z.string() }).describe("Window asked for"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Account activity result");

type ListActivitiesInput = z.infer<typeof ListActivitiesInputSchema>;
type ListActivitiesOutput = z.infer<typeof ListActivitiesOutputSchema>;

/** True when the valid JSON holds an integer that a number cannot carry exactly. */
function hasUnsafeInteger(json: string): boolean {
  const outsideStrings = json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, '""');
  const numbers = outsideStrings.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? [];
  return numbers.some((n) => /^-?\d+$/.test(n) && !Number.isSafeInteger(Number(n)));
}

/**
 * `extra_data` is JSON in a string. It stays as sent when it is not an object,
 * or when parsing would round an integer.
 */
function parseExtraData(row: Record<string, unknown>): Record<string, unknown> {
  if (typeof row.extra_data !== "string") return row;
  try {
    const parsed: unknown = JSON.parse(row.extra_data);
    // Scanned only once it has parsed: on a broken string the scan is quadratic.
    if (!parsed || typeof parsed !== "object" || hasUnsafeInteger(row.extra_data)) return row;
    return { ...row, extra_data: parsed };
  } catch {
    return row;
  }
}

export async function listActivitiesLogic(
  input: ListActivitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListActivitiesOutput> {
  const { metaService } = resolveSessionServices(sdkContext);

  // Both ends are always sent, so the answer can state the window it covers.
  // Graph takes Unix seconds.
  const untilSeconds = Math.floor((input.until ? Date.parse(input.until) : Date.now()) / 1000);
  const sinceSeconds = Math.floor(
    (input.since ? Date.parse(input.since) : untilSeconds * 1000 - WEEK_MS) / 1000
  );

  const result = await metaService.listActivities(
    input.adAccountId,
    {
      fields: ACTIVITY_FIELDS.join(","),
      since: String(sinceSeconds),
      until: String(untilSeconds),
      ...(input.category && { category: input.category }),
      ...(input.objectId && { oid: input.objectId }),
      ...(input.businessId && { business_id: input.businessId }),
      ...(input.limit && { limit: String(input.limit) }),
      ...(input.after && { after: input.after }),
    },
    context
  );

  const pagination = buildPaginationOutput({
    nextCursor: result.nextCursor,
    pageSize: result.rows.length,
    nextPageInputKey: "after",
  });

  return {
    activities: result.rows.map(parseExtraData),
    window: {
      since: new Date(sinceSeconds * 1000).toISOString(),
      until: new Date(untilSeconds * 1000).toISOString(),
    },
    pagination: { ...pagination, hasMore: pagination.hasMore || result.moreWithoutCursor },
    timestamp: new Date().toISOString(),
  };
}

export function listActivitiesResponseFormatter(
  result: ListActivitiesOutput,
  input?: ListActivitiesInput
): McpTextContent[] {
  const { activities, window, pagination } = result;
  const filters = [
    input?.category && `category ${input.category}`,
    input?.objectId && `object ${input.objectId}`,
  ].filter(Boolean);
  const asked = `Account activity from ${window.since} to ${window.until}${
    filters.length ? ` (${filters.join(", ")})` : ""
  }`;

  // The next call has to repeat what this one filtered on.
  const repeat = Object.entries({
    category: input?.category,
    objectId: input?.objectId,
    businessId: input?.businessId,
    since: window.since,
    until: window.until,
  })
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  const more = !pagination.hasMore
    ? ""
    : pagination.nextCursor === null
      ? "\n\nMore entries may exist: Meta linked a next page but gave no cursor. A narrower window may reach them."
      : `${formatPaginationHint(pagination)}, ${repeat}`;

  let body: string;
  if (activities.length > 0) {
    body = `${activities.length} entries${more}\n\n${JSON.stringify(activities, null, 2)}`;
  } else if (pagination.hasMore) {
    body = `This page is empty${more}`;
  } else if (input?.after) {
    body = "No further entries";
  } else {
    body = "No activity returned in that window. This says nothing about other times.";
    if (!input?.businessId) {
      body += " For an account in a business, Meta may need businessId.";
    }
  }

  return [{ type: "text" as const, text: `${asked}\n${body}\n\nTimestamp: ${result.timestamp}` }];
}

export const listActivitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListActivitiesInputSchema,
  outputSchema: ListActivitiesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "What changed in the last 7 days",
      input: { adAccountId: "act_123456789" },
    },
    {
      label: "Budget changes in one month",
      input: {
        adAccountId: "act_123456789",
        since: "2026-01-01T00:00:00Z",
        until: "2026-02-01T00:00:00Z",
        category: "BUDGET",
      },
    },
  ],
  logic: listActivitiesLogic,
  responseFormatter: listActivitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.activities"],
    contentBlocks: [0],
  },
};
