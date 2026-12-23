// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertPollableReportConfig } from "../../../services/ttd/ttd-reporting-service.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  writeOutcomeApplied,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_submit_report";
const TOOL_TITLE = "Submit TTD Report";
const TOOL_DESCRIPTION = `Submit a report to The Trade Desk without waiting for completion.

Returns a \`reportScheduleId\` immediately. Use \`ttd_check_report_status\` to poll for completion, then \`ttd_download_report\` to fetch results.

**Non-blocking workflow:**
1. \`ttd_submit_report\` → get \`reportScheduleId\`
2. \`ttd_check_report_status\` (repeat every 5-10s) → wait for "Complete"
3. \`ttd_download_report\` with the \`downloadUrl\` → get a bounded summary or paged row slice

Use \`ttd_get_report\` instead for a blocking convenience shortcut.`;

const REPORT_TYPE = "templated";

export const SubmitReportInputSchema = z
  .object({
    reportName: z.string().describe("Name for the report"),
    dateRange: z
      .enum([
        "Yesterday",
        "Last7Days",
        "Last14Days",
        "Last30Days",
        "LastXDays",
        "MonthToDate",
        "LastMonth",
        "QuarterToDate",
        "LastQuarter",
        "YearToDate",
        "Custom",
      ])
      .describe("Date range for the report (per TTD MyReports reportschedule/facets)"),
    reportTemplateId: z
      .number()
      .describe(
        "TTD report template ID — REQUIRED by TTD. Find IDs via ttd_list_report_templates or the TTD UI."
      ),
    fileFormat: z
      .enum(["CSV", "TSV", "ExcelPivot"])
      .optional()
      .default("CSV")
      .describe(
        "Report file format. Must match the template's format: CSV/TSV templates accept CSV or TSV; Excel-shaped templates require `ExcelPivot`. CSV download parsing only works with CSV/TSV outputs."
      ),
    scheduleStartDate: z
      .string()
      .optional()
      .describe(
        "ISO date or datetime when the schedule should first run. Defaults to today UTC at 00:00. Required by TTD for one-time schedules."
      ),
    advertiserIds: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "Advertiser IDs the report covers (at least one). Required: TTD's only REST execution-status query is scoped by advertiser, so a schedule without advertiser filters could never be polled by ttd_check_report_status."
      ),
    dimensions: z
      .array(z.string())
      .optional()
      .describe(
        "(legacy/ignored when ReportTemplateId is set) Report dimensions — TTD now requires a template."
      ),
    metrics: z
      .array(z.string())
      .optional()
      .describe(
        "(legacy/ignored when ReportTemplateId is set) Report metrics — TTD now requires a template."
      ),
    additionalConfig: z
      .record(z.string(), z.any())
      .optional()
      .describe("Additional report configuration fields (merged last)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the report request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be report submission) without calling the TTD API. No report schedule is created."
      ),
  })
  .describe("Parameters for submitting a TTD report");

export const SubmitReportOutputSchema = z
  .object({
    reportScheduleId: z
      .string()
      .optional()
      .describe(
        "Report schedule ID for status polling. Absent on a dry_run (nothing was submitted)."
      ),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No report was submitted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `report_requested` + scalar audit summary). Present on a confirmed execute. Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `submit_report` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the submission did: `applied` (TTD answered 2xx to the schedule POST with a ReportScheduleId), `refused` (with evidence: a check before any TTD request, such as a missing advertiser scope; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 2xx without a ReportScheduleId). Present on every answer of a real submission, error answers included; absent on a dry run, which submits nothing."
      ),
  })
  .describe("Report submission result");

type SubmitReportInput = z.infer<typeof SubmitReportInputSchema>;
type SubmitReportOutput = z.infer<typeof SubmitReportOutputSchema>;

/** `additionalConfig` adds report settings; it does not replace the arguments. */
function targetConflicts(input: SubmitReportInput) {
  return payloadTargetConflicts(
    input.additionalConfig,
    [
      { argument: "advertiserIds", value: input.advertiserIds, fields: ["AdvertiserFilters"] },
      { argument: "reportTemplateId", value: input.reportTemplateId, fields: ["ReportTemplateId"] },
      { argument: "reportName", value: input.reportName, fields: ["ReportScheduleName"] },
    ],
    "additionalConfig"
  );
}

/**
 * The write outcome (#422): a failure before the TTD request is a refusal with
 * evidence; a request that was sent is classified by what TTD answered
 * (`docs/write-outcome.md`). A dry run writes nothing and states none.
 */
export async function submitReportLogic(
  input: SubmitReportInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<SubmitReportOutput> {
  if (input.dry_run === true) return runSubmitReport(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runSubmitReport(input, context, sdkContext, markDispatched)
  );
}

async function runSubmitReport(
  input: SubmitReportInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<SubmitReportOutput> {
  // Effect-class write: no canonical entity snapshot. The capability is
  // `submit_report` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "submit_report",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect
  // (a report submission). No API call.
  if (input.dry_run === true) {
    const dryRun = buildSubmitReportEffectDryRun(input);
    return {
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  const { ttdReportingService } = resolveSessionServices(sdkContext);

  const startDate = input.scheduleStartDate ?? new Date().toISOString().slice(0, 10) + "T00:00:00";

  const reportConfig = {
    ReportScheduleName: input.reportName,
    ReportTemplateId: input.reportTemplateId,
    ReportFileFormat: input.fileFormat,
    ReportDateRange: input.dateRange,
    ReportFrequency: "Once" as const,
    ScheduleStartDate: startDate,
    TimeZone: "UTC",
    ReportDateFormat: "Sortable",
    ReportNumericFormat: "US",
    IncludeHeaders: true,
    ...(input.dimensions && { ReportDimensions: input.dimensions }),
    ...(input.metrics && { ReportMetrics: input.metrics }),
    AdvertiserFilters: input.advertiserIds,
    ...input.additionalConfig,
  };

  // Refuse before anything is created: a schedule with no advertiser filters
  // (e.g. `additionalConfig` overriding them) cannot be polled afterwards.
  assertPollableReportConfig(reportConfig);
  assertNoTargetConflicts(targetConflicts(input));

  markDispatched();
  const result = await ttdReportingService.createReportSchedule(reportConfig, context);

  const effect: EffectResult = {
    effectKind: "report_requested",
    summary: { report_type: REPORT_TYPE, report_handle: result.reportScheduleId },
  };

  return {
    reportScheduleId: result.reportScheduleId,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    // `createReportSchedule` returns only when TTD's 2xx carried a ReportScheduleId.
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Symbolic effect dry-run for `submit_report`. Validates the request (report
 * template ID must be a positive integer — Zod's `z.number()` admits floats,
 * zero, and negatives) and projects the would-be effect (a report submission).
 * TTD has no native report validate/preview, so both axes are symbolic. Pure (no I/O).
 */
function buildSubmitReportEffectDryRun(input: SubmitReportInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  // `additionalConfig` is merged last, so it can override the advertiser scope.
  const effectiveFilters =
    input.additionalConfig && "AdvertiserFilters" in input.additionalConfig
      ? input.additionalConfig.AdvertiserFilters
      : input.advertiserIds;
  if (!Array.isArray(effectiveFilters) || effectiveFilters.length === 0) {
    validationErrors.push({
      code: "MISSING_ADVERTISER_FILTERS",
      message:
        "The report must be scoped to at least one advertiser — ttd_check_report_status polls executions by advertiser",
      field: "advertiserIds",
    });
  }
  if (!Number.isInteger(input.reportTemplateId) || input.reportTemplateId <= 0) {
    validationErrors.push({
      code: "INVALID_TEMPLATE_ID",
      message: `reportTemplateId must be a positive integer — got ${String(input.reportTemplateId)}`,
      field: "reportTemplateId",
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: "report_requested",
    summary: { report_type: REPORT_TYPE },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function submitReportResponseFormatter(result: SubmitReportOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const rt = result.dryRun.expectedEffect?.summary.report_type ?? "report";
    return [
      {
        type: "text" as const,
        text:
          `Dry run: submitting a ${String(rt)} report ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No report was submitted.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Report submitted: ${result.reportScheduleId}\n\nUse \`ttd_check_report_status\` with this reportScheduleId to poll for completion.\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const submitReportTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: SubmitReportInputSchema,
  outputSchema: SubmitReportOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "submit_report",
      operation: ["submit_report"],
      // Effect-class: an async report submission with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.submit_report.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. TTD has no
      // native report validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Submit Yesterday report (Excel template)",
      input: {
        reportName: "Daily Performance",
        dateRange: "Yesterday",
        reportTemplateId: 16353,
        fileFormat: "ExcelPivot",
        advertiserIds: ["adv123abc"],
      },
    },
    {
      label: "Submit Last 7 Days report (CSV template)",
      input: {
        reportName: "Weekly Performance",
        dateRange: "Last7Days",
        reportTemplateId: 12345,
        fileFormat: "CSV",
        advertiserIds: ["adv123abc"],
      },
    },
  ],
  logic: submitReportLogic,
  responseFormatter: submitReportResponseFormatter,
  // A refusal's evidence carries the platform's own error message.
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
