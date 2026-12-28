// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { nextPageCursor } from "../../../services/meta/paging.js";
import {
  McpError,
  JsonRpcErrorCode,
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent, SdkContext } from "@cesteral/shared";

const TOOL_NAME = "meta_list_budget_schedules";
const TOOL_TITLE = "List Meta Budget Schedules";
const TOOL_DESCRIPTION = `List a campaign's budget schedules (temporary budget increases for high-demand periods). Read-only.

A MULTIPLIER budget_value is a multiplier, not money. ABSOLUTE values are returned unconverted: Meta's reference does not state their unit.`;

export const BUDGET_SCHEDULE_FIELDS = [
  "id",
  "budget_value",
  "budget_value_type",
  "recurrence_type",
  "time_start",
  "time_end",
] as const;

export const ListBudgetSchedulesInputSchema = z
  .object({
    campaignId: z.string().min(1).describe("Campaign ID"),
    limit: z.number().int().min(1).max(100).optional().describe("Schedules per page"),
    after: z.string().optional().describe("Cursor for next page of results"),
  })
  .describe("Parameters for listing budget schedules");

export const ListBudgetSchedulesOutputSchema = z
  .object({
    campaignId: z.string(),
    schedules: z
      .array(z.record(z.string(), z.any()))
      .describe("Budget schedules as Meta returned them"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Budget schedule list result");

type ListBudgetSchedulesInput = z.infer<typeof ListBudgetSchedulesInputSchema>;
type ListBudgetSchedulesOutput = z.infer<typeof ListBudgetSchedulesOutputSchema>;

export async function listBudgetSchedulesLogic(
  input: ListBudgetSchedulesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListBudgetSchedulesOutput> {
  const { metaService } = resolveSessionServices(sdkContext);

  const result = (await metaService.listBudgetSchedules(input.campaignId, context, {
    fields: BUDGET_SCHEDULE_FIELDS.join(","),
    ...(input.limit && { limit: String(input.limit) }),
    ...(input.after && { after: input.after }),
  })) as { data?: unknown; paging?: { next?: unknown } } | null;

  // A reply with no list is not an empty list.
  const data = result?.data;
  if (!Array.isArray(data)) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      "Meta's budget_schedules response carried no data array"
    );
  }

  const nextCursor = nextPageCursor(result?.paging);
  const pagination = buildPaginationOutput({
    nextCursor,
    pageSize: data.length,
    nextPageInputKey: "after",
  });
  // Meta linked a next page but gave no cursor to ask for it.
  const next = result?.paging?.next;
  const moreWithoutCursor = !nextCursor && typeof next === "string" && next.length > 0;

  return {
    campaignId: input.campaignId,
    schedules: data.map((row) =>
      row && typeof row === "object" ? (row as Record<string, unknown>) : {}
    ),
    pagination: { ...pagination, hasMore: pagination.hasMore || moreWithoutCursor },
    timestamp: new Date().toISOString(),
  };
}

/** One line per schedule; what Meta left out is said to be left out. */
function scheduleLine(schedule: Record<string, unknown>): string {
  const shown = (value: unknown, missing: string) => (value == null ? missing : String(value));
  const type = shown(schedule.budget_value_type, "type not reported");
  let value = shown(schedule.budget_value, "value not reported");
  if (schedule.budget_value != null) {
    if (schedule.budget_value_type === "MULTIPLIER") value += " (a multiplier, not an amount)";
    if (schedule.budget_value_type === "ABSOLUTE") {
      value += " (as Meta returned it; unit not stated in Meta's reference)";
    }
  }
  return `- ${shown(schedule.id, "no id")}: ${type} ${value}; ${shown(schedule.time_start, "start not reported")} to ${shown(schedule.time_end, "end not reported")}`;
}

export function listBudgetSchedulesResponseFormatter(
  result: ListBudgetSchedulesOutput,
  input?: ListBudgetSchedulesInput
): McpTextContent[] {
  const { campaignId, schedules, pagination } = result;
  const more = !pagination.hasMore
    ? ""
    : pagination.nextCursor === null
      ? "\n\nMore results may exist: Meta linked a next page but gave no cursor."
      : formatPaginationHint(pagination);
  let body: string;
  if (schedules.length > 0) {
    body = `Found ${schedules.length} budget schedule(s) for campaign ${campaignId}\n${schedules
      .map(scheduleLine)
      .join("\n")}${more}\n\n${JSON.stringify(schedules, null, 2)}`;
  } else if (input?.after || pagination.hasMore) {
    body = `No budget schedule on this page${more}`;
  } else {
    body = `Meta returned no budget schedule for campaign ${campaignId}`;
  }

  return [{ type: "text" as const, text: `${body}\n\nTimestamp: ${result.timestamp}` }];
}

export const listBudgetSchedulesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListBudgetSchedulesInputSchema,
  outputSchema: ListBudgetSchedulesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List a campaign's budget schedules",
      input: { campaignId: "23456789012345" },
    },
  ],
  logic: listBudgetSchedulesLogic,
  responseFormatter: listBudgetSchedulesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.schedules"],
    contentBlocks: [0],
  },
};
