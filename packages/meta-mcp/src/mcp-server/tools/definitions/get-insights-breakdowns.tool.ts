// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  computeMetaRowMetrics,
  metaConversionWarnings,
  MetaComputedMetricsInputSchema,
} from "../utils/computed-metrics.js";
import {
  buildMetaInsightsMetricContext,
  createMetaInsightsView,
  fetchInsightPages,
  formatInsightsCursorHint,
  formatMetaInsightsView,
  getMetaInsightsFetchLimit,
  metaBasisRequest,
  metaInsightsAccount,
  metaMissingActionsWarnings,
  metaMixedAttributionWarnings,
  metaSingleWindow,
} from "../utils/insights-view.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import { ReportViewInputSchema, ReportViewOutputSchema } from "@cesteral/shared";

const TOOL_NAME = "meta_get_insights_breakdowns";
const TOOL_TITLE = "Get Meta Ads Insights with Breakdowns";
const TOOL_DESCRIPTION = `Get performance insights broken down by dimension (age, gender, country, device, etc.).

**Common breakdowns:** age, gender, country, region, dma, device_platform, platform_position, publisher_platform

**Valid combinations:** age+gender OK, country+region NOT OK (same dimension).

**Action attribution windows:** 1d_click, 7d_click, 1d_view, 7d_view

**Gotchas:**
- Not all breakdown combinations are valid.
- Some breakdowns dramatically increase result volume.
- Use \`maxRows\` to control how many rows are returned.`;

export const GetInsightsBreakdownsInputSchema = z
  .object({
    entityId: z.string().min(1).describe("Entity ID to get insights for"),
    breakdowns: z
      .array(z.string())
      .min(1)
      .describe("Breakdown dimensions (e.g., ['age', 'gender'])"),
    fields: z.array(z.string()).optional().describe("Metrics to return"),
    datePreset: z.string().optional().describe("Date preset (last_7d, last_30d, etc.)"),
    timeRange: z
      .object({
        since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
        until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
      })
      .optional()
      .describe("Custom date range"),
    timeIncrement: z.string().optional().describe("Time granularity"),
    level: z.string().optional().describe("Aggregation level"),
    actionAttributionWindows: z
      .array(z.string())
      .optional()
      .describe("Attribution windows (e.g., ['1d_click', '7d_click'])"),
    after: z.string().optional().describe("Cursor for next page"),
    includeComputedMetrics: z
      .boolean()
      .optional()
      .default(false)
      .describe("Include computed CPA, ROAS, CPM, CTR, CPC derived from raw metrics"),
    countAllRows: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Page through the whole report so totalRows is exact (up to 5,000 rows / 50 API calls, one call per page). Default false: read only the rows this view returns; totalRows is then a lower bound whenever nextCursor is set"
      ),
  })
  .merge(MetaComputedMetricsInputSchema)
  .merge(ReportViewInputSchema)
  .describe("Parameters for getting Meta Ads insights with breakdowns");

export const GetInsightsBreakdownsOutputSchema = z
  .object({
    ...ReportViewOutputSchema.shape,
    nextCursor: z.string().optional(),
    has_more: z.boolean().describe("Whether more results are available via pagination"),
    totalCount: z.number(),
    timestamp: z.string().datetime(),
  })
  .describe("Breakdown insights result");

type GetInsightsBreakdownsInput = z.infer<typeof GetInsightsBreakdownsInputSchema>;
type GetInsightsBreakdownsOutput = z.infer<typeof GetInsightsBreakdownsOutputSchema>;

export async function getInsightsBreakdownsLogic(
  input: GetInsightsBreakdownsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetInsightsBreakdownsOutput> {
  const { metaInsightsService } = resolveSessionServices(sdkContext);

  // Meta's /insights edge gives no total count. Following the cursor to count
  // it costs a Graph call per page, so it happens only when asked.
  const basisRequest = metaBasisRequest(input);
  const result = await fetchInsightPages(
    (page) =>
      metaInsightsService.getInsightsBreakdowns(
        input.entityId,
        {
          breakdowns: input.breakdowns,
          fields: input.fields,
          extraFields: basisRequest.extraFields,
          datePreset: input.datePreset,
          timeRange: input.timeRange,
          timeIncrement: input.timeIncrement,
          level: input.level,
          actionAttributionWindows: input.actionAttributionWindows,
          limit: page.limit,
          after: page.after,
        },
        context
      ),
    {
      limit: getMetaInsightsFetchLimit(input),
      after: input.after,
      maxPages: input.countAllRows ? undefined : 1,
    }
  );

  const fetched = result.data as Record<string, unknown>[];
  let rows = basisRequest.strip(fetched);
  if (input.includeComputedMetrics) {
    rows = rows.map((row, i) => ({
      ...row,
      computedMetrics: computeMetaRowMetrics(fetched[i]!, input.conversionActionType, {
        attributionWindow: metaSingleWindow(input.actionAttributionWindows),
      }),
    }));
  }

  const account = metaInsightsAccount(input.entityId, fetched);
  const timezone = account
    ? await metaInsightsService.getAccountTimezone?.(account, context)
    : undefined;

  return {
    ...createMetaInsightsView({
      rows,
      nextCursor: result.nextCursor,
      input,
      exactCountHint: input.countAllRows
        ? "Narrow the date range or breakdowns to get an exact count."
        : "Set countAllRows to page through and count every row.",
      metricContext: buildMetaInsightsMetricContext({
        rows: fetched,
        nextCursor: result.nextCursor,
        datePreset: input.datePreset,
        timeRange: input.timeRange,
        timeIncrement: input.timeIncrement,
        timezone,
        conversionActionType: input.conversionActionType,
        actionAttributionWindows: input.actionAttributionWindows,
      }),
      dataWarnings: [
        ...metaMissingActionsWarnings({
          rows,
          fields: input.fields,
          after: input.after,
          nextCursor: result.nextCursor,
        }),
        ...metaMixedAttributionWarnings(fetched, input.actionAttributionWindows),
        ...(input.includeComputedMetrics
          ? metaConversionWarnings(
              fetched,
              input.conversionActionType,
              metaSingleWindow(input.actionAttributionWindows)
            )
          : []),
      ],
    }),
    nextCursor: result.nextCursor,
    has_more: !!result.nextCursor,
    totalCount: rows.length,
    timestamp: new Date().toISOString(),
  };
}

export function getInsightsBreakdownsResponseFormatter(
  result: GetInsightsBreakdownsOutput
): McpTextContent[] {
  const summary = `Retrieved ${result.returnedRows} breakdown row(s)`;
  const pagination = formatInsightsCursorHint(result);

  return [
    {
      type: "text" as const,
      text: `${summary}\n\n${formatMetaInsightsView(result, "Breakdown data")}${pagination}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getInsightsBreakdownsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetInsightsBreakdownsInputSchema,
  outputSchema: GetInsightsBreakdownsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Get age and gender breakdown for a campaign",
      input: {
        entityId: "23456789012345",
        breakdowns: ["age", "gender"],
        datePreset: "last_30d",
      },
    },
    {
      label: "Get country breakdown with attribution",
      input: {
        entityId: "act_123456789",
        breakdowns: ["country"],
        fields: ["impressions", "clicks", "spend", "actions"],
        datePreset: "last_7d",
        actionAttributionWindows: ["1d_click", "7d_click"],
        level: "campaign",
      },
    },
  ],
  logic: getInsightsBreakdownsLogic,
  responseFormatter: getInsightsBreakdownsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.headers", "$.selectedColumns", "$.rows", "$.previewRows", "$.warnings"],
    contentBlocks: [0],
  },
};
