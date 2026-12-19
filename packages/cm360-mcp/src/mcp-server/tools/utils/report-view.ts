// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import {
  appendComputedMetricsToRows,
  createReportView,
  parseCSV,
  type ReportViewInput,
  type ReportViewOutput,
} from "@cesteral/shared";
import { stripCm360ReportPreamble } from "./report-csv.js";

const CM360_COMPUTED_METRIC_ALIASES = {
  cost: ["mediaCost", "cost", "dfa:mediaCost", "Media Cost", "MediaCost"],
  impressions: ["impressions", "dfa:impressions", "Impressions"],
  clicks: ["clicks", "dfa:clicks", "Clicks"],
  conversions: ["totalConversions", "conversions", "dfa:totalConversions", "Total Conversions"],
  conversionValue: ["floodlightRevenue", "revenue", "totalRevenue", "dfa:floodlightRevenue"],
};

/**
 * The bounded view of a CM360 report file's CSV body, shared by
 * `cm360_download_report` and the blocking `cm360_get_report*` tools (which
 * download the file themselves before deleting the report they created).
 */
export function buildCm360ReportView(
  csvText: string,
  input: ReportViewInput & { includeComputedMetrics?: boolean }
): ReportViewOutput {
  const { headers, rows } = parseCSV(stripCm360ReportPreamble(csvText));

  if (headers.length === 0 && rows.length === 0) {
    return {
      headers: [],
      selectedColumns: [],
      totalRows: 0,
      returnedRows: 0,
      truncated: false,
      nextOffset: null,
      mode: input.mode ?? "summary",
      previewRows: input.mode === "rows" ? undefined : [],
      rows: input.mode === "rows" ? [] : undefined,
      warnings: [],
    };
  }

  const augmented = input.includeComputedMetrics
    ? appendComputedMetricsToRows(rows, CM360_COMPUTED_METRIC_ALIASES)
    : rows;
  const computedWarning = input.includeComputedMetrics
    ? augmented[0]?._computedMetricsWarnings
    : undefined;
  const augmentedHeaders = input.includeComputedMetrics
    ? [...headers, "cpa", "roas", "cpm", "ctr", "cpc"]
    : headers;

  return createReportView({
    headers: augmentedHeaders,
    rows: augmented,
    totalRows: rows.length,
    input,
    warnings: computedWarning ? [`computed metrics: ${computedWarning}`] : undefined,
  });
}

/** The delete of the report a blocking report call created, as the tool answers it. */
export const Cm360ReportCleanupSchema = z
  .object({
    reportId: z.string().describe("The report definition this call created"),
    deleted: z
      .boolean()
      .describe("false when the report could not be deleted and is still in the profile"),
    error: z.string().optional().describe("Why the delete failed, when it did"),
  })
  .describe("Whether the report this call created was deleted after its file was read");

/** A line for the text answer when a report was left behind; empty when it was deleted. */
export function cleanupNotice(cleanup: {
  reportId: string;
  deleted: boolean;
  error?: string;
}): string {
  return cleanup.deleted
    ? ""
    : `\n\nWARNING: report ${cleanup.reportId} was created for this call and could not be deleted, so it is still in the CM360 profile (${cleanup.error ?? "unknown error"}). Delete it with cm360_delete_report_schedule.`;
}
