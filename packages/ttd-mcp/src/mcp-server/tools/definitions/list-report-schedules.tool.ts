// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { computeNextPageToken } from "../../../services/ttd/ttd-service.js";
import {
  fromTtdSchedule,
  ReportScheduleSummarySchema,
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { McpTextContent, RequestContext, SdkContext } from "@cesteral/shared";

const TOOL_NAME = "ttd_list_report_schedules";
const TOOL_TITLE = "List TTD Report Schedules";
const TOOL_DESCRIPTION = `List report schedules (saved recurring or one-time reports).

Returns all report schedules accessible to the authenticated partner.
Filter by name to narrow results. TTD's schedule query has no working advertiser filter.

Use \`ttd_get_report_schedule\` to fetch full details for a specific schedule.
Use \`ttd_delete_report_schedule\` to remove a schedule.`;

export const ListReportSchedulesInputSchema = z
  .object({
    nameContains: z
      .string()
      .min(1)
      .optional()
      .describe("Only schedules whose name contains this text"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(50)
      .describe("Number of results per page (default 50, max 100)"),
    pageStartIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Zero-based start index for pagination"),
  })
  .describe("Parameters for listing TTD report schedules");

export const ListReportSchedulesOutputSchema = z
  .object({
    schedules: z
      .array(ReportScheduleSummarySchema)
      .describe("Canonical ReportScheduleSummary entries"),
    raw: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Raw TTD schedule envelopes (kept for platform-specific debugging)"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("List of report schedules (normalized to ReportScheduleSummary)");

type ListReportSchedulesInput = z.infer<typeof ListReportSchedulesInputSchema>;
type ListReportSchedulesOutput = z.infer<typeof ListReportSchedulesOutputSchema>;

export async function listReportSchedulesLogic(
  input: ListReportSchedulesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListReportSchedulesOutput> {
  const { ttdReportingService } = resolveSessionServices(sdkContext);

  const pageSize = input.pageSize ?? 50;
  const pageStartIndex = input.pageStartIndex ?? 0;

  const query: Record<string, unknown> = {
    PageSize: pageSize,
    PageStartIndex: pageStartIndex,
  };

  if (input.nameContains) {
    query.NameContains = input.nameContains;
  }

  const result = (await ttdReportingService.listReportSchedules(query, context)) as Record<
    string,
    unknown
  >;

  const rawSchedules = (result.Result as Array<Record<string, unknown>>) ?? [];
  const totalCount = result.TotalFilteredCount as number | undefined;
  const schedules = rawSchedules.map((r) => fromTtdSchedule(r));
  // This endpoint answers with `ResultCount` (the rows in this page) and no
  // total, so a full page is what says there may be more.
  const nextPageStartIndex = computeNextPageToken(
    pageStartIndex,
    schedules.length,
    pageSize,
    result
  );

  return {
    schedules,
    raw: rawSchedules,
    pagination: buildPaginationOutput({
      nextCursor: nextPageStartIndex ?? null,
      pageSize: schedules.length,
      totalCount,
      nextPageInputKey: "pageStartIndex",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function listReportSchedulesResponseFormatter(
  result: ListReportSchedulesOutput
): McpTextContent[] {
  if (result.schedules.length === 0) {
    return [
      {
        type: "text" as const,
        text: `No report schedules found.\n\nUse \`ttd_create_report_schedule\` to create one.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }

  const { pageSize, totalCount } = result.pagination;
  return [
    {
      type: "text" as const,
      text:
        `Found ${pageSize} report schedule(s)` +
        (totalCount !== undefined ? ` (${totalCount} total)` : "") +
        `:\n\n${JSON.stringify(result.schedules, null, 2)}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listReportSchedulesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListReportSchedulesInputSchema,
  outputSchema: ListReportSchedulesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "List all schedules",
      input: {},
    },
    {
      label: "Filter by name",
      input: {
        nameContains: "Weekly performance",
        pageSize: 25,
      },
    },
  ],
  logic: listReportSchedulesLogic,
  responseFormatter: listReportSchedulesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.schedules", "$.raw"],
    contentBlocks: [0],
  },
};
