// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import {
  captureQueryCleanup,
  QueryCleanupSchema,
  withQueryCleanupNotice,
} from "../utils/query-cleanup.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  createReportView,
  formatReportViewResponse,
  ReportViewInputSchema,
  ReportViewOutputSchema,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, ToolDefinition, ToolUntrustedDeclaration } from "@cesteral/shared";
import { addQueryValidationIssues, validateQueryParams } from "../utils/query-validation.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { ReportRunOptions } from "../../../services/bid-manager/BidManagerService.js";

const TOOL_NAME = "dbm_run_custom_query";
const TOOL_TITLE = "Run Custom Query";
const TOOL_DESCRIPTION = `Execute a custom Bid Manager API query with any combination of filters and metrics.

For available options, fetch these MCP Resources:
- filter-types://dbm/all - Complete list of ~280 filter/dimension types
- filter-types://dbm/category/{slug} - Category-specific filter subsets (e.g. filter-types://dbm/category/time)
- metric-types://dbm/all - Complete list of ~100 metric types
- metric-types://dbm/category/{slug} - Category-specific metric subsets (e.g. metric-types://dbm/category/video)
- report-types://dbm - Report types and date range presets
- query-examples://dbm - Example queries for common use cases

Common groupBys: FILTER_DATE, FILTER_MEDIA_PLAN, FILTER_LINE_ITEM, FILTER_DEVICE_TYPE
Common metrics: METRIC_IMPRESSIONS, METRIC_CLICKS, METRIC_CTR, METRIC_TOTAL_MEDIA_COST_ADVERTISER
A METRIC_*_ADVERTISER metric needs FILTER_ADVERTISER_CURRENCY in groupBys (METRIC_*_PARTNER: FILTER_PARTNER_CURRENCY), or Bid Manager rejects the query.`;

/**
 * Input schema - uses simplified string types to stay under stdio limits
 * Full validation happens server-side using generated Zod schemas
 */
export const RunCustomQueryInputSchema = z
  .object({
    reportType: z
      .string()
      .default("STANDARD")
      .describe(
        "Report type: STANDARD (default), FLOODLIGHT, YOUTUBE, GRP, REACH, UNIQUE_REACH_AUDIENCE, INVENTORY_AVAILABILITY. See report-types://dbm"
      ),

    groupBys: z
      .array(z.string())
      .min(1)
      .describe(
        "Dimensions to group results by (e.g., FILTER_DATE, FILTER_MEDIA_PLAN, FILTER_LINE_ITEM). See filter-types://dbm/all"
      ),

    metrics: z
      .array(z.string())
      .min(1)
      .describe(
        "Metrics to include (e.g., METRIC_IMPRESSIONS, METRIC_CLICKS, METRIC_CTR). See metric-types://dbm/all"
      ),

    filters: z
      .array(
        z.object({
          type: z.string().describe("Filter type (e.g., FILTER_ADVERTISER)"),
          value: z.string().describe("Filter value (e.g., advertiser ID)"),
        })
      )
      .optional()
      .describe("Filters to apply. Example: [{type: 'FILTER_ADVERTISER', value: '123456'}]"),

    dateRange: z
      .union([
        z.object({
          preset: z
            .string()
            .describe(
              "Preset: LAST_7_DAYS, LAST_30_DAYS, MONTH_TO_DATE, PREVIOUS_MONTH, YEAR_TO_DATE, etc."
            ),
        }),
        z.object({
          startDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
            .describe("Start date YYYY-MM-DD"),
          endDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
            .describe("End date YYYY-MM-DD"),
        }),
      ])
      .describe(
        "Date range: {preset: 'LAST_7_DAYS'} or {startDate: '2025-01-01', endDate: '2025-01-31'}"
      ),

    strictValidation: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "If true (default), reject unknown filters/metrics. If false, pass through to API."
      ),
  })
  .merge(ReportViewInputSchema)
  .extend({
    aggregateBy: ReportViewInputSchema.shape.aggregateBy.describe(
      "Group rows by these report columns (headers, e.g. 'Date') before pagination. Metric columns are aggregated per group; a dimension column (one from groupBys) not listed here is left out of the aggregated rows unless aggregateMetrics names it. totalRows reflects the post-aggregation row count."
    ),
    aggregateMetrics: ReportViewInputSchema.shape.aggregateMetrics.describe(
      "Aggregation function per metric column (sum/avg/count/min/max). Metric columns not listed default to sum, which is wrong for a rate such as CTR: use avg or leave the column out. A dimension column not in aggregateBy is aggregated only when listed here (count is the meaningful choice). Non-numeric values are treated as 0 with a warning."
    ),
  })
  .superRefine((input, ctx) => {
    addQueryValidationIssues(ctx, input);
    if ("startDate" in input.dateRange) {
      const { startDate, endDate } = input.dateRange;
      if (startDate > endDate) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["dateRange", "endDate"],
          message: `endDate (${endDate}) is before startDate (${startDate})`,
        });
      }
    }
  })
  .describe("Parameters for executing a custom Bid Manager query");

/**
 * #204: where platform free text sits in a custom query's result. Report rows
 * carry line item, insertion order and creative names typed into DV360, and
 * headers, selected columns and warnings are built from the report's own
 * columns. The text block renders a preview of those rows. Shared with the
 * async variant, which returns the same shape.
 */
export const RUN_CUSTOM_QUERY_UNTRUSTED_CONTENT: ToolUntrustedDeclaration = {
  structuredPaths: ["$.headers", "$.selectedColumns", "$.rows", "$.previewRows", "$.warnings"],
  contentBlocks: [0],
};

/**
 * Output schema
 */
export const RunCustomQueryOutputSchema = z
  .object({
    queryId: z.string().describe("Bid Manager query ID"),
    reportId: z.string().describe("Bid Manager report ID"),
    status: z.string().describe("Query execution status"),
    rowCount: z.number().describe("Total number of rows in the report"),
    ...ReportViewOutputSchema.shape,
    cleanup: QueryCleanupSchema.optional(),
    timestamp: z.string().datetime().describe("Execution timestamp"),
  })
  .describe("Custom query execution result");

export type RunCustomQueryInput = z.infer<typeof RunCustomQueryInputSchema>;
export type RunCustomQueryOutput = z.infer<typeof RunCustomQueryOutputSchema>;

/**
 * Tool logic
 */
export async function runCustomQueryLogic(
  input: RunCustomQueryInput,
  _context: RequestContext,
  sdkContext?: SdkContext,
  runOptions?: ReportRunOptions
): Promise<RunCustomQueryOutput> {
  const strictValidation = input.strictValidation !== false;

  // Validate parameters
  const { warnings, errors } = validateQueryParams(input, strictValidation);

  if (errors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Custom query validation failed with ${errors.length} issue(s). Resolve invalid values and retry.`,
      {
        issues: errors.map((error) => ({
          code: error.code,
          message: error.message,
          value: error.value,
          resourceUri: error.resourceUri,
          path: error.path,
        })),
        requestId: _context?.requestId,
      }
    );
  }

  // Resolve services for this session
  const { bidManagerService } = resolveSessionServices(sdkContext);
  const queryCleanup = captureQueryCleanup();

  // Execute custom query via BidManagerService
  const result = await bidManagerService.executeCustomQuery(
    {
      reportType: input.reportType,
      groupBys: input.groupBys,
      metrics: input.metrics,
      filters: input.filters,
      dateRange: input.dateRange,
    },
    // Omitted for the synchronous tool, so the run is capped at
    // reportSyncMaxWallTimeMs; the async task tool passes { maxWallTimeMs: null }.
    // The delete of the saved query is captured here, whichever caller set the cap.
    { ...runOptions, onCleanup: queryCleanup.options.onCleanup }
  );

  const warningsOut = warnings.length > 0 ? [...warnings] : [];
  const rows = result.data;
  const plan = aggregationPlan(result.columns, input, warningsOut);

  return {
    queryId: result.queryId,
    reportId: result.reportId,
    status: result.status,
    rowCount: result.rowCount,
    ...createReportView({
      headers: plan.headers,
      rows,
      totalRows: result.rowCount,
      input: { ...input, aggregateBy: plan.aggregateBy },
      warnings: warningsOut,
    }),
    cleanup: queryCleanup.get(),
    timestamp: new Date().toISOString(),
  };
}

/**
 * The report columns and grouping to aggregate with when `aggregateBy` is set.
 *
 * Bid Manager writes one column per groupBy, then one per metric, in request
 * order (seen live: `Date,Advertiser ID,Line Item ID,Advertiser Currency,
 * Impressions,Click Rate (CTR),Total Media Cost (Advertiser Currency)`), so the
 * first `headers.length - metrics.length` columns are dimensions.
 *
 * - When no `aggregateBy` entry names a report column, the shared report view
 *   skips aggregation (and warns), so the headers are returned unchanged:
 *   dropping dimensions then would only strip the dates and IDs from raw rows.
 * - A currency dimension (`Advertiser Currency`, `Partner Currency`) is always
 *   grouped by: a cost metric is in that currency, and summing it across
 *   advertisers or partners that bill in different currencies gives a number
 *   in no currency. Bid Manager's own totals row leaves such a cost empty.
 * - The shared report view sums every non-grouping column by default, which
 *   turns an ID column such as "Line Item ID" into a meaningless total. Any
 *   other dimension column the caller neither groups by nor names in
 *   `aggregateMetrics` is therefore left out of the aggregated rows.
 *
 * Each adjustment is reported in `warnings`.
 */
export function aggregationPlan(
  headers: string[],
  input: Pick<RunCustomQueryInput, "metrics" | "aggregateBy" | "aggregateMetrics">,
  warnings: string[]
): { headers: string[]; aggregateBy: string[] | undefined } {
  const aggregateBy = input.aggregateBy;
  if (!aggregateBy || !aggregateBy.some((column) => headers.includes(column))) {
    return { headers, aggregateBy };
  }
  const dimensions = headers.slice(0, Math.max(0, headers.length - input.metrics.length));
  const grouped = new Set(aggregateBy);
  const named = new Set(Object.keys(input.aggregateMetrics ?? {}));

  const currencies = dimensions.filter(
    (header) => CURRENCY_COLUMN_PATTERN.test(header) && !grouped.has(header)
  );
  if (currencies.length > 0) {
    warnings.push(
      `Added ${currencies.join(", ")} to aggregateBy: cost metrics are in that currency and are never summed across currencies.`
    );
  }
  const groupedWithCurrency = new Set([...grouped, ...currencies]);

  const dropped = dimensions.filter(
    (header) => !groupedWithCurrency.has(header) && !named.has(header)
  );
  if (dropped.length > 0) {
    warnings.push(
      `Dimension columns not in aggregateBy were left out of the aggregated rows: ${dropped.join(", ")}. ` +
        "Add them to aggregateBy to group by them, or name them in aggregateMetrics (e.g. count) to aggregate them."
    );
  }
  const droppedSet = new Set(dropped);
  return {
    headers: headers.filter((header) => !droppedSet.has(header)),
    aggregateBy: [...aggregateBy, ...currencies],
  };
}

/** Report column headers of the currency dimensions (FILTER_ADVERTISER_CURRENCY, FILTER_PARTNER_CURRENCY). */
const CURRENCY_COLUMN_PATTERN = /^(Advertiser|Partner) Currency$/;

/**
 * Response formatter
 */
export function runCustomQueryResponseFormatter(
  result: RunCustomQueryOutput,
  input: RunCustomQueryInput
): McpTextContent[] {
  const dateRangeStr =
    "preset" in input.dateRange
      ? input.dateRange.preset
      : `${input.dateRange.startDate} to ${input.dateRange.endDate}`;

  return [
    {
      type: "text" as const,
      text: `Custom Query Results

Query Details:
- Report Type: ${input.reportType}
- Group By: ${input.groupBys.join(", ")}
- Metrics: ${input.metrics.join(", ")}
- Date Range: ${dateRangeStr}
- Filters: ${input.filters?.map((f) => `${f.type}=${f.value}`).join(", ") || "none"}
${result.warnings ? `\nWarnings:\n${result.warnings.map((w) => `- ${w}`).join("\n")}` : ""}

Results: ${result.rowCount} rows

${formatReportViewResponse(result, "Data preview")}`,
    },
  ];
}

/**
 * Tool definition
 */
export const runCustomQueryTool: ToolDefinition<
  typeof RunCustomQueryInputSchema,
  typeof RunCustomQueryOutputSchema
> = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: RunCustomQueryInputSchema,
  outputSchema: RunCustomQueryOutputSchema,
  untrustedContent: RUN_CUSTOM_QUERY_UNTRUSTED_CONTENT,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Campaign delivery with preset date range",
      input: {
        reportType: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_MEDIA_PLAN", "FILTER_ADVERTISER_CURRENCY"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS", "METRIC_TOTAL_MEDIA_COST_ADVERTISER"],
        dateRange: { preset: "LAST_7_DAYS" },
      },
    },
    {
      label: "Custom date range with advertiser filter",
      input: {
        reportType: "STANDARD",
        groupBys: ["FILTER_ADVERTISER", "FILTER_LINE_ITEM", "FILTER_ADVERTISER_CURRENCY"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_REVENUE_ADVERTISER"],
        filters: [{ type: "FILTER_ADVERTISER", value: "1234567" }],
        dateRange: { startDate: "2025-01-01", endDate: "2025-01-31" },
      },
    },
    {
      label: "YouTube report",
      input: {
        reportType: "YOUTUBE",
        groupBys: ["FILTER_DATE", "FILTER_LINE_ITEM"],
        metrics: ["METRIC_TRUEVIEW_VIEWS", "METRIC_TRUEVIEW_VIEW_RATE"],
        dateRange: { preset: "LAST_30_DAYS" },
      },
    },
  ],
  logic: runCustomQueryLogic,
  responseFormatter: withQueryCleanupNotice(runCustomQueryResponseFormatter),
};
