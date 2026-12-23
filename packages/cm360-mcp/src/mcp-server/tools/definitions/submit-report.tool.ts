// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { targetConflictsOf, Cm360ProfileIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  cm360AfterFirstWriteOptions,
  cm360WriteOutcomeOptions,
} from "../../../services/cm360/write-outcome.js";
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
import {
  buildTypedReportConfig,
  CM360DatePresetSchema,
  CM360ReportTypeSchema,
  genericCriteriaSchema,
  validateTypedCriteriaUsage,
} from "../utils/report-config.js";
import type { CM360ReportConfig } from "../../../services/cm360/cm360-reporting-service.js";

const TOOL_NAME = "cm360_submit_report";
const TOOL_TITLE = "Submit CM360 Report";
const TOOL_DESCRIPTION = `Submit a CM360 report without waiting for completion (non-blocking).

Creates the report definition and triggers execution, then returns immediately with the reportId and fileId. Use cm360_check_report_status to poll for completion, then cm360_download_report to fetch results.

Three-step async workflow:
1. cm360_submit_report -> get reportId + fileId
2. cm360_check_report_status -> check status
3. cm360_download_report -> download when REPORT_AVAILABLE`;

export const SubmitReportInputSchema = z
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
      .describe("Additional report configuration fields"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the report request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be report submission) without calling the CM360 API. No report is created."
      ),
  })
  .superRefine(validateTypedCriteriaUsage)
  .describe("Parameters for submitting a CM360 report");

export const SubmitReportOutputSchema = z
  .object({
    reportId: z
      .string()
      .optional()
      .describe("Report ID for status polling. Absent on a dry_run (nothing was submitted)."),
    fileId: z
      .string()
      .optional()
      .describe("File ID for status polling. Absent on a dry_run (nothing was submitted)."),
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
        "What the write did: `applied` (both the report create and its run answered 2xx with an id), `refused` (a check before any CM360 request, such as a declined confirmation, or a 4xx to the report create whose CM360 error reason the vendor documents as a failed request, see docs/write-outcome.md; a failed run is always `unknown`) or `unknown` (a timeout, a lost reply, any other 4xx, a 5xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Report submission result");

type SubmitReportInput = z.infer<typeof SubmitReportInputSchema>;
type SubmitReportOutput = z.infer<typeof SubmitReportOutputSchema>;

export async function submitReportLogic(
  input: SubmitReportInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<SubmitReportOutput> {
  // The write outcome (#422, #493): a failure before the first request (the
  // report create) is a refusal with evidence; the create's own answer is
  // classified like any CM360 write (services/cm360/write-outcome.ts); once the
  // report exists, a failure of its run is `unknown`, whatever the status,
  // because the create was written. A dry run states none.
  if (input.dry_run === true) {
    return runSubmitReport(
      input,
      context,
      sdkContext,
      () => {},
      () => {}
    );
  }
  let reportCreated = false;
  return withWriteFailureOutcome(
    () => (reportCreated ? cm360AfterFirstWriteOptions : cm360WriteOutcomeOptions),
    (markDispatched) =>
      runSubmitReport(input, context, sdkContext, markDispatched, () => {
        reportCreated = true;
      })
  );
}

async function runSubmitReport(
  input: SubmitReportInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void,
  markReportCreated: () => void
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
      dryRun: withTargetConflicts(
        dryRun,
        targetConflictsOf(input, input.additionalConfig, "additionalConfig")
      ),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflictsOf(input, input.additionalConfig, "additionalConfig"));

  const { cm360ReportingService } = resolveSessionServices(sdkContext);

  const reportConfig = buildTypedReportConfig(input) as CM360ReportConfig;

  const result = (await cm360ReportingService.createReport(
    input.profileId,
    reportConfig,
    context,
    () => {
      markDispatched();
    },
    markReportCreated
  )) as Record<string, string>;

  // The report was created (POST /reports) and its run started (POST
  // /reports/{id}/run); each answer's id is what the next step needs. Without
  // both ids the submission is not confirmed, and there is no handle to name.
  const confirmed =
    typeof result.reportId === "string" &&
    result.reportId.length > 0 &&
    typeof result.fileId === "string" &&
    result.fileId.length > 0;

  const effect: EffectResult | undefined = confirmed
    ? {
        effectKind: "report_requested",
        summary: { report_type: input.type, report_handle: result.reportId },
      }
    : undefined;

  return {
    reportId: result.reportId,
    fileId: result.fileId,
    timestamp: new Date().toISOString(),
    ...(effect ? { effect } : {}),
    dispatchedCapability,
    writeOutcome: confirmed
      ? writeOutcomeApplied()
      : writeOutcomeUnknown(
          "CM360 answered 2xx without the report id or the file id, so the submission is not confirmed"
        ),
  };
}

/**
 * Symbolic effect dry-run for `submit_report`. Validates the request (report
 * name non-empty — Zod's `z.string()` admits the empty string) and projects
 * the would-be effect (a report submission). CM360 has no native report
 * validate/preview, so both axes are symbolic. Pure (no I/O).
 */
function buildSubmitReportEffectDryRun(input: SubmitReportInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  if (input.name.trim().length === 0) {
    validationErrors.push({
      code: "INVALID_REPORT_NAME",
      message: "name must be a non-empty report name",
      field: "name",
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: "report_requested",
    summary: { report_type: input.type },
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
      text: `Report submitted: ${result.reportId} (file: ${result.fileId})\n\nUse cm360_check_report_status with reportId="${result.reportId}" and fileId="${result.fileId}" to check status.\nOnce REPORT_AVAILABLE, use cm360_download_report with the download URL.\n\nTimestamp: ${result.timestamp}`,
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
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "submit_report",
      operation: ["submit_report"],
      // Effect-class: an async report submission with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "cm360.submit_report.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. CM360 has no
      // native report validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Submit a standard report using datePreset (non-blocking)",
      input: {
        profileId: "123456",
        name: "Campaign Performance Report",
        type: "STANDARD",
        datePreset: "LAST_30_DAYS",
        criteria: {
          dimensions: [{ name: "campaign" }],
          metricNames: ["impressions", "clicks", "mediaCost"],
        },
      },
    },
    {
      label: "Submit a cross-media reach report",
      input: {
        profileId: "123456",
        name: "Cross Media Reach",
        type: "CROSS_MEDIA_REACH",
        crossMediaReachCriteria: {
          dateRange: { relativeDateRange: "LAST_30_DAYS" },
          dimensions: [{ name: "campaign" }],
          metricNames: ["uniqueReach"],
          dimensionFilters: [],
        },
      },
    },
  ],
  logic: submitReportLogic,
  responseFormatter: submitReportResponseFormatter,
  // Returns only platform-generated report and file IDs; the dry run is symbolic and the text names only IDs.
  // A refusal's evidence can carry the platform's own error text.
  untrustedContent: { structuredPaths: ["$.writeOutcome.evidence"], contentBlocks: [] },
};
