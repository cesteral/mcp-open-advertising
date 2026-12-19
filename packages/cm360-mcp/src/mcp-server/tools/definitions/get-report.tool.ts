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
  genericCriteriaSchema,
  validateTypedCriteriaUsage,
} from "../utils/report-config.js";
import type { CM360ReportConfig } from "../../../services/cm360/cm360-reporting-service.js";

const TOOL_NAME = "cm360_get_report";
const TOOL_TITLE = "Get CM360 Report";
const TOOL_DESCRIPTION = `Create and run a CM360 report, polling until completion (blocking), and return its rows.

Uses the CM360 Reports API async workflow:
1. Create report definition
2. Trigger execution
3. Poll until REPORT_AVAILABLE
4. Download the file and return a bounded summary or page of rows
5. Delete the report definition this call created (also when the run fails)

The report is deleted once its file has been read, so nothing is left in the profile and no download URL is returned. If the delete fails the answer says so (\`cleanup.deleted\` is false) and names the report. This may take 30-120 seconds depending on report complexity.`;

export const GetReportInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    name: z.string().describe("Name for the report"),
    type: CM360ReportTypeSchema.describe("Report type"),
    datePreset: CM360DatePresetSchema.optional().describe(
      "Preset date range. Injected into the correct report criteria dateRange when not already set"
    ),
    criteria: genericCriteriaSchema.optional().describe("Criteria for STANDARD reports"),
    reachCriteria: genericCriteriaSchema.optional().describe("Criteria for REACH reports"),
    pathToConversionCriteria: genericCriteriaSchema
      .optional()
      .describe("Criteria for PATH_TO_CONVERSION reports"),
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
  .superRefine(validateTypedCriteriaUsage)
  .describe("Parameters for generating a CM360 report");

export const GetReportOutputSchema = z
  .object({
    reportId: z.string().describe("Report ID (the report is deleted once the file was read)"),
    fileId: z.string().describe("Report file ID"),
    file: z.record(z.string(), z.any()).describe("Report file details"),
    ...ReportViewOutputSchema.shape,
    cleanup: Cm360ReportCleanupSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Report generation result");

type GetReportInput = z.infer<typeof GetReportInputSchema>;
type GetReportOutput = z.infer<typeof GetReportOutputSchema>;

export async function getReportLogic(
  input: GetReportInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetReportOutput> {
  assertNoSchedulingConfig(TOOL_NAME, input.additionalConfig);
  const { cm360ReportingService } = resolveSessionServices(sdkContext);

  const reportConfig = buildTypedReportConfig(input) as CM360ReportConfig;

  const result = await cm360ReportingService.runReport(input.profileId, reportConfig, context);

  return {
    reportId: result.reportId,
    fileId: result.fileId,
    file: result.file,
    ...buildCm360ReportView(result.csvText, input),
    cleanup: result.cleanup,
    timestamp: new Date().toISOString(),
  };
}

export function getReportResponseFormatter(result: GetReportOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Report generated: ${result.reportId} (file: ${result.fileId})\n\n${formatReportViewResponse(result, "Report data")}${cleanupNotice(result.cleanup)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getReportTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetReportInputSchema,
  outputSchema: GetReportOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Standard campaign delivery report using datePreset",
      input: {
        profileId: "123456",
        name: "Campaign Delivery - Last 7 Days",
        type: "STANDARD",
        datePreset: "LAST_7_DAYS",
        criteria: {
          dimensions: [{ name: "campaign" }, { name: "date" }],
          metricNames: ["impressions", "clicks", "totalConversions", "mediaCost"],
        },
      },
    },
    {
      label: "Floodlight conversion report",
      input: {
        profileId: "123456",
        name: "Floodlight Conversions MTD",
        type: "FLOODLIGHT",
        floodlightCriteria: {
          dateRange: { relativeDateRange: "MONTH_TO_DATE" },
          dimensions: [{ name: "activity" }, { name: "campaign" }],
          metricNames: ["floodlightImpressions", "floodlightClicks", "floodlightRevenue"],
        },
      },
    },
  ],
  logic: getReportLogic,
  responseFormatter: getReportResponseFormatter,
  // file is the raw CM360 report file resource; reportId, fileId and downloadUrl are platform-generated.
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
