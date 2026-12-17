// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { reportCsvStore } from "../../../services/session-services.js";
import {
  assertSafeDownloadUrl,
  ComputedMetricsFlagSchema,
  createServiceDownloadedReportView,
  extractReportIdFromUrl,
  fetchGuardedDownload,
  formatReportViewResponse,
  parseCSV,
  ReportViewInputSchema,
  ReportViewOutputSchema,
  StoredReportBodyOutputSchema,
  spillBodyToGcs,
  McpError,
  JsonRpcErrorCode,
  mapHttpStatusToJsonRpc,
  type ServiceDownloadedReport,
} from "@cesteral/shared";
import type { McpTextContent, RequestContext } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "ttd_download_report";
const TOOL_TITLE = "Download TTD Report";
const TOOL_DESCRIPTION = `Download and parse a TTD report from a download URL.

After generating a report with \`ttd_get_report\`, use the returned \`downloadUrl\` to fetch and parse the CSV data. TTD-hosted report URLs require server-side \`TTD-Auth\`, so this tool fetches the report and returns a bounded view that stays within MCP response-size limits. Excel (\`ExcelPivot\`) reports are refused.

**Workflow:**
1. Run \`ttd_get_report\` → get \`downloadUrl\`
2. Run \`ttd_download_report\` with that URL → get a summary preview or a paged row slice

**Options:**
- \`mode: "summary"\` (default) returns headers, counts, and a small preview
- \`mode: "rows"\` returns one bounded page of rows
- \`columns\` projects returned rows to selected columns
- \`offset\` and \`maxRows\` page through rows; \`maxRows\` is capped at 200`;

export const DownloadReportInputSchema = z
  .object({
    downloadUrl: z.string().url().describe("Report download URL from ttd_get_report"),
    storeRawCsv: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Persist the full CSV body in the in-process report-csv store and return " +
          "a `report-csv://ttd/{id}` resource URI. Use when a downstream tool/user needs " +
          "the complete CSV but the model only needs a bounded preview. Entries " +
          "expire after 30 minutes. Sensitive token-like values are redacted before storage."
      ),
  })
  .merge(ReportViewInputSchema)
  .merge(ComputedMetricsFlagSchema)
  .describe("Parameters for downloading a TTD report");

export const DownloadReportOutputSchema = z
  .object({
    ...ReportViewOutputSchema.shape,
    timestamp: z.string().datetime(),
    ...StoredReportBodyOutputSchema.shape,
  })
  .describe("Downloaded report data");

type DownloadInput = z.infer<typeof DownloadReportInputSchema>;
type DownloadOutput = z.infer<typeof DownloadReportOutputSchema>;

const TTD_COMPUTED_METRIC_ALIASES = {
  cost: ["TotalCost", "AdvertiserCost", "PartnerCost"],
  impressions: ["Impressions"],
  clicks: ["Clicks"],
  conversions: ["TotalConversions", "Conversions"],
  conversionValue: ["TotalConversionsValue", "ConversionValue"],
};

const ALLOWED_REPORT_HOSTNAME_PATTERN = /(?:^|\.)(?:thetradedesk\.com|amazonaws\.com)$/;

/** The same hosts as `ALLOWED_REPORT_HOSTNAME_PATTERN`, applied to every redirect hop. */
const TTD_REPORT_DOWNLOAD_HOST_SUFFIXES = ["thetradedesk.com", "amazonaws.com"] as const;

function isAllowedReportUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl);
    return ALLOWED_REPORT_HOSTNAME_PATTERN.test(hostname);
  } catch {
    return false;
  }
}

function detectBinarySpreadsheet(
  bytes: Uint8Array,
  contentType: string | null,
  downloadUrl: string
): string | null {
  const normalizedType = contentType?.toLowerCase() ?? "";
  const lowerUrl = downloadUrl.toLowerCase();

  const isZipSignature =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;

  const looksLikeSpreadsheet =
    normalizedType.includes("spreadsheetml") ||
    normalizedType.includes("application/zip") ||
    normalizedType.includes("application/octet-stream") ||
    lowerUrl.includes(".xlsx") ||
    isZipSignature;

  if (!looksLikeSpreadsheet) return null;

  return (
    "This download appears to be an XLSX/ExcelPivot report, not CSV. " +
    "ttd_download_report currently supports CSV parsing only. " +
    "Regenerate the report in CSV format or use a CSV-based report workflow before calling this tool."
  );
}

export async function downloadReportLogic(
  input: DownloadInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<DownloadOutput> {
  const { authAdapter } = resolveSessionServices(sdkContext);

  assertSafeDownloadUrl(input.downloadUrl, { toolName: TOOL_NAME });

  if (!isAllowedReportUrl(input.downloadUrl)) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Report download URL must be from *.thetradedesk.com or *.amazonaws.com. Got: ${new URL(input.downloadUrl).hostname}`
    );
  }

  return createServiceDownloadedReportView({
    input,
    sessionId: sdkContext?.sessionId,
    reportCsvStore,
    spillBodyToGcs,
    spillServer: "ttd",
    reportId: extractReportIdFromUrl(input.downloadUrl),
    computedMetricAliases: TTD_COMPUTED_METRIC_ALIASES,
    download: async ({ fetchLimit }): Promise<ServiceDownloadedReport> => {
      // TTD-hosted download URLs (api.thetradedesk.com/v3/myreports/view/...)
      // require the TTD-Auth header. Pre-signed AWS S3 URLs carry their own
      // signature and must NOT receive auth headers (would 400/403).
      const { hostname } = new URL(input.downloadUrl);
      const requestInit: RequestInit = /thetradedesk\.com$/.test(hostname)
        ? { headers: { "TTD-Auth": await authAdapter.getAccessToken() } }
        : {};

      // Redirects are followed by hand: every hop must be on a TTD or S3 host
      // and pass the SSRF checks, and `TTD-Auth` is dropped once a hop changes
      // origin. No runtime strips a custom header on redirect, so with
      // `redirect: "follow"` a TTD host redirecting to S3 handed it the token.
      const response = await fetchGuardedDownload(input.downloadUrl, {
        timeoutMs: 60_000,
        init: requestInit,
        toolName: TOOL_NAME,
        allowedHostSuffixes: TTD_REPORT_DOWNLOAD_HOST_SUFFIXES,
        credentialHeaders: ["TTD-Auth"],
      });
      if (!response.ok) {
        throw new McpError(
          mapHttpStatusToJsonRpc(response.status),
          `Failed to download report: ${response.status} ${response.statusText}`
        );
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      const contentType = response.headers.get("content-type");
      const binarySpreadsheetError = detectBinarySpreadsheet(bytes, contentType, input.downloadUrl);
      if (binarySpreadsheetError) {
        throw new McpError(JsonRpcErrorCode.InvalidRequest, binarySpreadsheetError);
      }

      const csvText = new TextDecoder("utf-8").decode(bytes);
      const { headers, rows: recordRows } = parseCSV(csvText);
      const limited = recordRows.slice(0, fetchLimit);
      const rows = limited.map((record) => headers.map((h) => record[h] ?? ""));

      return {
        headers,
        rows,
        totalRows: recordRows.length,
        rawCsv: csvText,
        rawMimeType: "text/csv",
      };
    },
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
        downloadUrl: "https://reports.thetradedesk.com/results/abc123def456/report.csv",
      },
    },
    {
      label: "Download selected columns as a paged row slice",
      input: {
        downloadUrl: "https://reports.thetradedesk.com/results/xyz789uvw012/report.csv",
        mode: "rows",
        columns: ["Site", "Impressions", "TotalCost"],
        maxRows: 50,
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
