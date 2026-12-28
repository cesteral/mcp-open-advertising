// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "gads_list_change_events";
const TOOL_TITLE = "List Google Ads Change History";
const TOOL_DESCRIPTION = `List an account's change history (GAQL \`change_event\`), newest first: who changed what, with old and new values. Google's limits: the last 30 days only, up to 3 minutes delay, and Google Ads Editor changes are not included.`;

/** `ChangeEventResourceType` (v26), without UNSPECIFIED, UNKNOWN and the feed types. */
const RESOURCE_TYPES = [
  "AD",
  "AD_GROUP",
  "AD_GROUP_AD",
  "AD_GROUP_ASSET",
  "AD_GROUP_BID_MODIFIER",
  "AD_GROUP_CRITERION",
  "ASSET",
  "ASSET_SET",
  "ASSET_SET_ASSET",
  "CAMPAIGN",
  "CAMPAIGN_ASSET",
  "CAMPAIGN_ASSET_SET",
  "CAMPAIGN_BUDGET",
  "CAMPAIGN_CRITERION",
  "CUSTOMER_ASSET",
] as const;

const DateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
  }, "Not a calendar date");

export const ListChangeEventsInputSchema = z
  .object({
    customerId: CustomerIdSchema,
    startDate: DateSchema.optional().describe(
      "YYYY-MM-DD, account time zone; default the 7 days ending on endDate (fewer near the 30-day limit)"
    ),
    endDate: DateSchema.optional().describe("YYYY-MM-DD, inclusive; default today"),
    campaignId: z
      .string()
      .regex(/^\d+$/)
      .optional()
      .describe("Only events naming this campaign; shared budget changes may not"),
    resourceTypes: z.array(z.enum(RESOURCE_TYPES)).min(1).optional(),
    maxResults: z.number().int().min(1).max(10000).optional().default(50),
  })
  .superRefine((input, ctx) => {
    if (input.startDate && input.endDate && input.startDate > input.endDate) {
      ctx.addIssue({
        code: "custom",
        path: ["endDate"],
        message: "endDate is before startDate",
      });
    }
  })
  .describe("Parameters for listing change history");

const ChangeSchema = z.object({
  changedAt: z.string().optional(),
  resourceType: z.string().optional(),
  resourceName: z.string().optional(),
  operation: z.string().optional(),
  clientType: z.string().optional(),
  userEmail: z.string().optional(),
  changedFields: z.array(z.string()).optional(),
  campaignId: z.string().optional(),
  adGroupId: z.string().optional(),
  oldValues: z.record(z.string(), z.any()).optional(),
  newValues: z.record(z.string(), z.any()).optional(),
});

export const ListChangeEventsOutputSchema = z
  .object({
    changes: z.array(ChangeSchema),
    startDate: z.string(),
    endDate: z.string(),
    limitReached: z.boolean().describe("true: there may be more changes in the range"),
    timestamp: z.string().datetime(),
  })
  .describe("Change history");

type ListChangeEventsInput = z.infer<typeof ListChangeEventsInputSchema>;
type ListChangeEventsOutput = z.infer<typeof ListChangeEventsOutputSchema>;
type Change = z.infer<typeof ChangeSchema>;

const FIELDS = [
  "change_date_time",
  "change_resource_type",
  "change_resource_name",
  "resource_change_operation",
  "client_type",
  "user_email",
  "changed_fields",
  "old_resource",
  "new_resource",
  "campaign",
  "ad_group",
]
  .map((field) => `change_event.${field}`)
  .join(", ");

function dateInTimeZone(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addDays(date: string, days: number): string {
  const time = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(time).toISOString().slice(0, 10);
}

/**
 * The inclusive dates to ask for. "Today" is the account's: Google's API team says
 * `change_date_time` is in the account's time zone
 * (https://groups.google.com/g/adwords-api/c/ajtFPMP97Js), and the filter is taken
 * to be too. The zone is read only when a date is left out.
 */
async function resolveDates(
  input: ListChangeEventsInput,
  gadsService: ReturnType<typeof resolveSessionServices>["gadsService"],
  context: RequestContext
): Promise<{ startDate: string; endDate: string }> {
  if (input.startDate && input.endDate) {
    return { startDate: input.startDate, endDate: input.endDate };
  }
  const timeZone = await gadsService.getCustomerTimeZone(input.customerId, context);
  const today = dateInTimeZone(new Date(), timeZone);
  if (input.startDate) {
    // A start after the account's today must not come back as a reversed range.
    return {
      startDate: input.startDate,
      endDate: input.startDate > today ? input.startDate : today,
    };
  }
  const endDate = input.endDate ?? today;
  const weekStart = addDays(endDate, -6);
  // Google refuses a start older than 30 days. An endDate older than that is
  // left for Google to refuse.
  const earliest = addDays(today, -29);
  const startDate = weekStart < earliest ? earliest : weekStart;
  return { startDate: startDate > endDate ? endDate : startDate, endDate };
}

function buildQuery(input: ListChangeEventsInput, startDate: string, endDate: string): string {
  const where = [
    `change_event.change_date_time >= '${startDate}'`,
    `change_event.change_date_time < '${addDays(endDate, 1)}'`,
    ...(input.campaignId
      ? [`change_event.campaign = 'customers/${input.customerId}/campaigns/${input.campaignId}'`]
      : []),
    ...(input.resourceTypes
      ? [
          `change_event.change_resource_type IN (${input.resourceTypes.map((t) => `'${t}'`).join(", ")})`,
        ]
      : []),
  ];
  return `SELECT ${FIELDS} FROM change_event WHERE ${where.join(" AND ")} ORDER BY change_event.change_date_time DESC LIMIT ${input.maxResults}`;
}

const camelCase = (value: string) =>
  value.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/**
 * The changed fields' values in `old_resource` / `new_resource`, which wrap the
 * resource under its type (`{ campaignBudget: {…} }`); field paths are relative
 * to it. A path with no value is left out. An event that lists no changed fields
 * keeps the resource whole.
 */
function changedValues(
  wrapper: unknown,
  resourceType: string | undefined,
  paths: string[]
): Record<string, unknown> | undefined {
  const wrapped = wrapper as Record<string, unknown> | undefined;
  const resource = resourceType ? wrapped?.[camelCase(resourceType.toLowerCase())] : undefined;
  if (paths.length === 0) {
    const whole = (resource ?? wrapped) as Record<string, unknown> | undefined;
    return whole && Object.keys(whole).length > 0 ? whole : undefined;
  }
  const values: Array<[string, unknown]> = [];
  for (const path of paths) {
    let value = resource;
    for (const segment of path.split(".")) {
      value = (value as Record<string, unknown> | undefined)?.[segment];
    }
    if (value !== undefined) values.push([path, value]);
  }
  return values.length > 0 ? Object.fromEntries(values) : undefined;
}

function toChange(event: Record<string, unknown>): Change {
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const resourceType = text(event.changeResourceType);
  // ProtoJSON writes a FieldMask as one comma-separated string.
  const changedFields = text(event.changedFields)?.split(",").map(camelCase);
  const change: Change = {
    changedAt: text(event.changeDateTime),
    resourceType,
    resourceName: text(event.changeResourceName),
    operation: text(event.resourceChangeOperation),
    clientType: text(event.clientType),
    userEmail: text(event.userEmail),
    changedFields,
    campaignId: text(event.campaign)?.split("/").pop(),
    adGroupId: text(event.adGroup)?.split("/").pop(),
    oldValues: changedValues(event.oldResource, resourceType, changedFields ?? []),
    newValues: changedValues(event.newResource, resourceType, changedFields ?? []),
  };
  return Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
}

export async function listChangeEventsLogic(
  input: ListChangeEventsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListChangeEventsOutput> {
  const { gadsService } = resolveSessionServices(sdkContext);
  const { startDate, endDate } = await resolveDates(input, gadsService, context);

  const result = await gadsService.gaqlSearch(
    input.customerId,
    buildQuery(input, startDate, endDate),
    input.maxResults,
    undefined,
    context
  );
  const rows = result.results as unknown as Array<{ changeEvent?: Record<string, unknown> }>;
  const changes = rows.map((row) => toChange(row.changeEvent ?? {}));

  return {
    changes,
    startDate,
    endDate,
    limitReached: changes.length >= input.maxResults || result.nextPageToken !== undefined,
    timestamp: new Date().toISOString(),
  };
}

export function listChangeEventsResponseFormatter(
  result: ListChangeEventsOutput
): McpTextContent[] {
  const summary = `${result.changes.length} change(s) returned for ${result.startDate} to ${result.endDate} (both included, account time zone).`;
  const limit = result.limitReached
    ? "\nLimit reached: there may be more. Raise maxResults or narrow the dates."
    : "";
  const coverage =
    "Coverage: the last 30 days only, up to 3 minutes delay, and no Google Ads Editor changes.";
  const rows = result.changes.length > 0 ? `\n\n${JSON.stringify(result.changes, null, 2)}` : "";

  return [
    {
      type: "text" as const,
      text: `${summary}${limit}\n${coverage}${rows}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listChangeEventsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListChangeEventsInputSchema,
  outputSchema: ListChangeEventsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Campaign and ad changes to one campaign",
      input: {
        customerId: "1234567890",
        campaignId: "123456789",
        resourceTypes: ["CAMPAIGN", "AD_GROUP_AD"],
      },
    },
  ],
  logic: listChangeEventsLogic,
  responseFormatter: listChangeEventsResponseFormatter,
  // Changed values are entity names, ad and keyword text; userEmail is free text.
  untrustedContent: {
    structuredPaths: ["$.changes"],
    contentBlocks: [0],
  },
};
