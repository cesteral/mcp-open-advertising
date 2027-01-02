// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  appendMetaComputedMetricsToRows,
  metaConversionWarnings,
  MetaComputedMetricsInputSchema,
} from "../utils/computed-metrics.js";
import { buildMetaInsightsMetricContext } from "../utils/insights-view.js";
import {
  ComputedMetricsFlagSchema,
  createReportView,
  formatReportViewResponse,
  getReportViewFetchLimit,
  ReportViewInputSchema,
  ReportViewOutputSchema,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "meta_download_report";
const TOOL_TITLE = "Download Meta Report Results";
const TOOL_DESCRIPTION = `Download results from a completed Meta Ads async insights report.

Only call this after \`meta_check_report_status\` returns \`isComplete: true\` (status "Job Completed").

Returns the insights data rows from the completed report run.`;

export const DownloadReportInputSchema = z
  .object({
    reportRunId: z.string().min(1).describe("Report run ID from meta_submit_report"),
    cursor: z
      .string()
      .optional()
      .describe(
        "Meta paging cursor returned as nextCursor by a previous call. This tool pages via cursor; offset is not supported."
      ),
  })
  .merge(ReportViewInputSchema.omit({ offset: true }))
  .merge(ComputedMetricsFlagSchema)
  .merge(MetaComputedMetricsInputSchema)
  .describe("Parameters for downloading Meta report results");

export const DownloadReportOutputSchema = z
  .object({
    reportRunId: z.string(),
    ...ReportViewOutputSchema.shape,
    fetchedAllRows: z
      .boolean()
      .describe(
        "Whether all available report rows were fetched. When false, totalRows is a lower bound and nextCursor should be used to continue."
      ),
    nextCursor: z
      .string()
      .optional()
      .describe("Cursor for additional rows when maxRows capped the result set"),
    timestamp: z.string().datetime(),
  })
  .describe("Downloaded report results");

type DownloadReportInput = z.infer<typeof DownloadReportInputSchema>;
type DownloadReportOutput = z.infer<typeof DownloadReportOutputSchema>;

export async function downloadReportLogic(
  input: DownloadReportInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DownloadReportOutput> {
  const { metaInsightsService } = resolveSessionServices(sdkContext);

  const result = await metaInsightsService.getReportResults(
    input.reportRunId,
    { limit: getReportViewFetchLimit(input), after: input.cursor },
    context
  );
  const rawRows = result.data as Record<string, unknown>[];
  // Rows keep Meta's own values (array fields such as `actions` included);
  // computed columns are derived from them, never from stringified copies.
  const rows = input.includeComputedMetrics
    ? appendMetaComputedMetricsToRows(rawRows, input.conversionActionType)
    : rawRows;
  const warnings = result.fetchedAllRows
    ? []
    : ["More rows are available. Call again with cursor set to nextCursor to continue."];

  if (input.includeComputedMetrics) {
    warnings.push(...metaConversionWarnings(rawRows, input.conversionActionType));
  }

  const view = createReportView({
    rows,
    totalRows: rows.length + (result.fetchedAllRows ? 0 : 1),
    input,
    metricContext: buildMetaInsightsMetricContext({
      rows: rawRows,
      // Where the report is read in parts, its days are not known from one of them.
      nextCursor: input.cursor ?? result.nextCursor,
      conversionActionType: input.conversionActionType,
    }),
    warnings,
  });

  return {
    reportRunId: input.reportRunId,
    ...view,
    // This tool takes no `offset`, so never point the caller at one.
    nextOffset: null,
    warnings: view.warnings.filter(
      (w) => !w.startsWith("More rows are available. Call again with offset")
    ),
    fetchedAllRows: result.fetchedAllRows,
    nextCursor: result.nextCursor,
    timestamp: new Date().toISOString(),
  };
}

export function downloadReportResponseFormatter(result: DownloadReportOutput): McpTextContent[] {
  const summary = `Downloaded ${result.returnedRows} row(s) from report ${result.reportRunId}`;
  const truncationNote = result.fetchedAllRows
    ? ""
    : `\n\nResults were capped before the full report was exhausted.${result.nextCursor ? ` Continue from cursor: ${result.nextCursor}` : ""}`;

  return [
    {
      type: "text" as const,
      text: `${summary}\n\n${formatReportViewResponse(result, "Report data")}${truncationNote}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const downloadReportTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DownloadReportInputSchema,
  outputSchema: DownloadReportOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Download results from a completed report",
      input: {
        reportRunId: "6082575495383",
        mode: "summary",
      },
    },
  ],
  logic: downloadReportLogic,
  responseFormatter: downloadReportResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.headers", "$.selectedColumns", "$.rows", "$.previewRows", "$.warnings"],
    contentBlocks: [0],
  },
};
