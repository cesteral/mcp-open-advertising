// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { Cm360ProfileIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  ComputedMetricsFlagSchema,
  formatReportViewResponse,
  ReportViewInputSchema,
  ReportViewOutputSchema,
} from "@cesteral/shared";
import {
  buildCm360ReportView,
  Cm360ReportCleanupSchema,
  cleanupNotice,
} from "../utils/report-view.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import {
  assertNoSchedulingConfig,
  buildTypedReportConfig,
  CM360DatePresetSchema,
  CM360ReportTypeSchema,
  ensureReportSupportsBreakdowns,
  genericCriteriaSchema,
  getReportCriteriaFromConfig,
  validateTypedCriteriaUsage,
} from "../utils/report-config.js";
import type { CM360ReportConfig } from "../../../services/cm360/cm360-reporting-service.js";

const TOOL_NAME = "cm360_get_report_breakdowns";
const TOOL_TITLE = "Get CM360 Report with Breakdowns";
const TOOL_DESCRIPTION = `Create and run a CM360 report with additional breakdown dimensions (blocking).

Like \`cm360_get_report\` but merges \`breakdownDimensions\` into the report criteria alongside any
dimensions already specified in \`criteria\`. Use this to segment results by device, date, geography,
creative, or any other CM360 dimension.

**Common breakdown dimensions:** date, campaign, advertiser, site, creative, creativeType, device, country

This may take 30-120 seconds depending on report complexity.

Downloads the report file and returns a bounded summary or page of rows (\`includeComputedMetrics: true\` appends CPA, ROAS, CPM, CTR, CPC). The report definition this call created is deleted once the file was read, also when the run fails, so nothing is left in the profile and no download URL is returned. If the delete fails the answer says so (\`cleanup.deleted\` is false) and names the report.`;

export const GetReportBreakdownsInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    name: z.string().describe("Name for the report"),
    type: CM360ReportTypeSchema.describe("Report type"),
    breakdownDimensions: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "Dimension names to break down by (e.g., ['date', 'device', 'country']). These are merged into criteria.dimensions."
      ),
    datePreset: CM360DatePresetSchema.optional().describe(
      "Preset date range. Injected into the correct report criteria dateRange when not already set"
    ),
    criteria: genericCriteriaSchema.optional().describe("Criteria for STANDARD reports"),
    reachCriteria: genericCriteriaSchema.optional().describe("Criteria for REACH reports"),
    floodlightCriteria: genericCriteriaSchema
      .optional()
      .describe("Criteria for FLOODLIGHT reports"),
    crossMediaReachCriteria: genericCriteriaSchema
      .optional()
      .describe("Criteria for CROSS_MEDIA_REACH reports"),
    additionalConfig: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Additional report configuration fields. schedule and delivery are refused: use cm360_create_report_schedule for recurring or emailed reports"
      ),
  })
  .merge(ReportViewInputSchema)
  .merge(ComputedMetricsFlagSchema)
  .superRefine((input, ctx) => {
    validateTypedCriteriaUsage(input as Parameters<typeof validateTypedCriteriaUsage>[0], ctx);
    if (input.type === "PATH_TO_CONVERSION") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["type"],
        message: "cm360_get_report_breakdowns does not support PATH_TO_CONVERSION",
      });
    }
  })
  .describe("Parameters for generating a CM360 report with breakdown dimensions");

export const GetReportBreakdownsOutputSchema = z
  .object({
    reportId: z.string().describe("Report ID"),
    fileId: z.string().describe("Report file ID"),
    file: z.record(z.string(), z.any()).describe("Report file details"),
    ...ReportViewOutputSchema.shape,
    appliedDimensions: z.array(z.string()).describe("All dimension names used in the report"),
    cleanup: Cm360ReportCleanupSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Report with breakdowns result");

type GetReportBreakdownsInput = z.infer<typeof GetReportBreakdownsInputSchema>;
type GetReportBreakdownsOutput = z.infer<typeof GetReportBreakdownsOutputSchema>;

export async function getReportBreakdownsLogic(
  input: GetReportBreakdownsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetReportBreakdownsOutput> {
  assertNoSchedulingConfig(TOOL_NAME, input.additionalConfig);
  const { cm360ReportingService } = resolveSessionServices(sdkContext);

  const criteriaField = ensureReportSupportsBreakdowns(input.type);
  const baseCriteria = (getReportCriteriaFromConfig(input, input.type) ?? {}) as Record<
    string,
    unknown
  >;
  const existingDimensions: { name: string }[] =
    (baseCriteria?.dimensions as { name: string }[] | undefined) ?? [];
  const existingDimensionNames = new Set(existingDimensions.map((d) => d.name));

  // Append breakdown dimensions not already present
  const breakdownDimensionObjects = input.breakdownDimensions
    .filter((d) => !existingDimensionNames.has(d))
    .map((d) => ({ name: d }));

  const mergedDimensions = [...existingDimensions, ...breakdownDimensionObjects];

  const mergedCriteria = {
    ...baseCriteria,
    dimensions: mergedDimensions,
  };

  const reportConfig = buildTypedReportConfig({
    ...input,
    [criteriaField]: mergedCriteria,
  }) as CM360ReportConfig;

  const result = await cm360ReportingService.runReport(input.profileId, reportConfig, context);

  return {
    reportId: result.reportId,
    fileId: result.fileId,
    file: result.file,
    ...buildCm360ReportView(result.csvText, input),
    appliedDimensions: mergedDimensions.map((d) => d.name),
    cleanup: result.cleanup,
    timestamp: new Date().toISOString(),
  };
}

export function getReportBreakdownsResponseFormatter(
  result: GetReportBreakdownsOutput
): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Report generated: ${result.reportId} (file: ${result.fileId})\nApplied dimensions: ${result.appliedDimensions.join(", ")}\n\n${formatReportViewResponse(result, "Report data")}${cleanupNotice(result.cleanup)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getReportBreakdownsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetReportBreakdownsInputSchema,
  outputSchema: GetReportBreakdownsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Standard report broken down by date and device using datePreset",
      input: {
        profileId: "123456",
        name: "Campaign Performance by Device - Last 7 Days",
        type: "STANDARD",
        breakdownDimensions: ["date", "device"],
        datePreset: "LAST_7_DAYS",
        criteria: {
          metricNames: ["impressions", "clicks", "mediaCost"],
        },
      },
    },
    {
      label: "Floodlight report broken down by country and creative",
      input: {
        profileId: "123456",
        name: "Floodlight by Country - MTD",
        type: "FLOODLIGHT",
        breakdownDimensions: ["country", "creative"],
        floodlightCriteria: {
          dateRange: { relativeDateRange: "MONTH_TO_DATE" },
          metricNames: ["floodlightImpressions", "floodlightClicks", "floodlightRevenue"],
        },
      },
    },
  ],
  logic: getReportBreakdownsLogic,
  responseFormatter: getReportBreakdownsResponseFormatter,
  // file is the raw CM360 report file resource; appliedDimensions is built from the caller's own criteria, and reportId, fileId and downloadUrl are platform-generated.
  untrustedContent: {
    structuredPaths: [
      "$.file",
      "$.headers",
      "$.selectedColumns",
      "$.rows",
      "$.previewRows",
      "$.warnings",
    ],
    contentBlocks: [0],
  },
};
