// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { reportCsvStore } from "../../../services/session-services.js";
import { SNAPCHAT_MICROS_PER_CURRENCY_UNIT } from "../utils/computed-metrics.js";
import {
  assertSafeDownloadUrl,
  ComputedMetricsFlagSchema,
  createServiceDownloadedReportView,
  extractReportIdFromUrl,
  formatReportViewResponse,
  ReportViewInputSchema,
  ReportViewOutputSchema,
  StoredReportBodyOutputSchema,
  spillBodyToGcs,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "snapchat_download_report";
const TOOL_TITLE = "Download Snapchat Report";
const TOOL_DESCRIPTION = `Download and parse a Snapchat report from a download URL.

After a report task is \`complete\` (via \`snapchat_check_report_status\`), use the \`downloadUrl\` to fetch and parse the CSV data.

**Workflow:**
1. \`snapchat_submit_report\` → get \`taskId\`
2. \`snapchat_check_report_status\` → get \`downloadUrl\` when \`complete\`
3. \`snapchat_download_report\` with that URL → get a bounded summary or paged row slice

**Options:**
- \`mode: "summary"\` (default) returns headers, counts, and a small preview
- \`mode: "rows"\` returns one bounded page of rows
- \`columns\` projects returned rows to selected columns
- \`offset\` and \`maxRows\` page through rows; \`maxRows\` is capped at 200`;

export const DownloadReportInputSchema = z
  .object({
    downloadUrl: z.string().url().describe("Report download URL from snapchat_check_report_status"),
    storeRawCsv: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Persist the full CSV body in the in-process report-csv store and return " +
          "a `report-csv://snapchat/{id}` resource URI. Entries expire after 30 minutes."
      ),
  })
  .merge(ReportViewInputSchema)
  .merge(ComputedMetricsFlagSchema)
  .describe("Parameters for downloading a Snapchat report");

export const DownloadReportOutputSchema = z
  .object({
    ...ReportViewOutputSchema.shape,
    timestamp: z.string().datetime(),
    ...StoredReportBodyOutputSchema.shape,
  })
  .describe("Downloaded report data");

type DownloadInput = z.infer<typeof DownloadReportInputSchema>;
type DownloadOutput = z.infer<typeof DownloadReportOutputSchema>;

// Snapchat-specific alias: "swipes" is Snapchat's term for clicks; "spend" is cost.
const SNAPCHAT_COMPUTED_METRIC_ALIASES = {
  cost: ["spend", "cost"],
  impressions: ["impressions"],
  clicks: ["swipes", "clicks"],
  conversions: ["conversion_purchases", "conversions"],
  conversionValue: ["conversion_purchases_value", "conversion_value"],
};

export async function downloadReportLogic(
  input: DownloadInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<DownloadOutput> {
  const { snapchatReportingService } = resolveSessionServices(sdkContext);

  // The URL arrives from the MCP client — refuse non-https, IP-literal and
  // internal hosts before fetching it server-side.
  assertSafeDownloadUrl(input.downloadUrl, { toolName: TOOL_NAME });

  return createServiceDownloadedReportView({
    input,
    sessionId: sdkContext?.sessionId,
    reportCsvStore,
    spillBodyToGcs,
    spillServer: "snapchat",
    reportId: extractReportIdFromUrl(input.downloadUrl),
    computedMetricAliases: SNAPCHAT_COMPUTED_METRIC_ALIASES,
    // `spend` and `conversion_purchases_value` are micro-currency, as
    // snapchat_get_report / get_report_breakdowns already treat the same
    // async CSV; computing on raw micros made CPA/CPM/CPC 1,000,000x too large.
    computedMetricMoneyDivisor: SNAPCHAT_MICROS_PER_CURRENCY_UNIT,
    download: ({ fetchLimit, includeRawCsv }) =>
      snapchatReportingService.downloadReport(input.downloadUrl, fetchLimit, undefined, {
        includeRawCsv,
      }),
  });
}

export function downloadReportResponseFormatter(result: DownloadOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: formatReportViewResponse(result, "Report data"),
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
      label: "Download report summary preview",
      input: {
        downloadUrl: "https://analytics.snapchat.com/reports/task-abc123/report.csv",
      },
    },
    {
      label: "Download selected columns as a paged row slice",
      input: {
        downloadUrl: "https://analytics.snapchat.com/reports/task-xyz789/report.csv",
        mode: "rows",
        columns: ["campaign_id", "impressions", "spend"],
        maxRows: 50,
      },
    },
  ],
  logic: downloadReportLogic,
  responseFormatter: downloadReportResponseFormatter,
  // Mirrors meta; spill.error is our own GCS error (not platform) and is also copied into warnings; rawCsvResourceUri body is marked by report-csv-resource.ts.
  untrustedContent: {
    structuredPaths: ["$.headers", "$.selectedColumns", "$.rows", "$.previewRows", "$.warnings"],
    contentBlocks: [0],
  },
};
