// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  elicitDeleteConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  writeOutcomeApplied,
  refusedBeforeDispatch,
} from "@cesteral/shared";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_delete_report_schedule";
const TOOL_TITLE = "Delete TTD Report Schedule";
const TOOL_DESCRIPTION = `Delete a TTD report schedule, which stops it running.

**TTD does not remove it:** the schedule is disabled, stays in \`ttd_list_report_schedules\`, and can be switched back on with \`ttd_update_report_schedule\`.

Use \`ttd_list_report_schedules\` to find the schedule ID.`;

const EFFECT_KIND = "report_schedule_deleted";
const ENTITY_LABEL = "report_schedule";

export const DeleteReportScheduleInputSchema = z
  .object({
    scheduleId: z.string().min(1).describe("Report schedule ID to delete"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be schedule deletion) without prompting for confirmation or calling the TTD API. Nothing is deleted."
      ),
  })
  .describe("Parameters for deleting a TTD report schedule");

export const DeleteReportScheduleOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    scheduleId: z.string().describe("ID of the schedule"),
    deleted: z
      .boolean()
      .describe("TTD accepted the delete. It disables the schedule, not removes it"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was deleted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `report_schedule_deleted` + scalar audit summary). Present on a confirmed execute. Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `delete_schedule` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the delete did: `applied` (TTD answered 2xx to the DELETE), `refused` (with evidence: a declined confirmation or another check before any TTD request; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a re-sent DELETE). Present on every answer of a real delete, error answers included; absent on a dry run, which deletes nothing."
      ),
  })
  .describe("Deletion confirmation");

type DeleteReportScheduleInput = z.infer<typeof DeleteReportScheduleInputSchema>;
type DeleteReportScheduleOutput = z.infer<typeof DeleteReportScheduleOutputSchema>;

/**
 * The write outcome (#422): a failure before the TTD request is a refusal with
 * evidence; a request that was sent is classified by what TTD answered
 * (`docs/write-outcome.md`). A dry run writes nothing and states none.
 */
export async function deleteReportScheduleLogic(
  input: DeleteReportScheduleInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteReportScheduleOutput> {
  if (input.dry_run === true) return runDeleteReportSchedule(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runDeleteReportSchedule(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteReportSchedule(
  input: DeleteReportScheduleInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DeleteReportScheduleOutput> {
  // Effect-class write: a report schedule is not a canonical ad entity, so there
  // is no entity snapshot. The capability is `delete_schedule` with a null kind.
  const dispatchedCapability: DispatchedCapability = {
    operation: "delete_schedule",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect
  // (a report-schedule deletion). No confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = buildEffectDryRun(input);
    return {
      confirmed: true,
      scheduleId: input.scheduleId,
      deleted: false,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const confirmed = await elicitDeleteConfirmation({
    entityLabel: "report schedule",
    entityId: input.scheduleId,
    consequence: "TTD disables the schedule and keeps it in the list. It will stop running.",
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      scheduleId: input.scheduleId,
      deleted: false,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The deletion was declined at the confirmation prompt"),
    };
  }

  const { ttdReportingService } = resolveSessionServices(sdkContext);

  markDispatched();
  await ttdReportingService.deleteReportSchedule(input.scheduleId, context);

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_label: ENTITY_LABEL, schedule_handle: input.scheduleId },
  };

  return {
    confirmed: true,
    scheduleId: input.scheduleId,
    deleted: true,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    // The DELETE resolved: TTD answered 2xx.
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Symbolic effect dry-run for `delete_report_schedule`. Validates the request
 * (scheduleId non-empty — guards against whitespace-only ids Zod's `.min(1)`
 * admits) and projects the would-be effect. TTD has no native validate/preview,
 * so both axes are symbolic. Pure (no I/O).
 */
function buildEffectDryRun(input: DeleteReportScheduleInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  if (input.scheduleId.trim().length === 0) {
    validationErrors.push({
      code: "INVALID_SCHEDULE_ID",
      message: "scheduleId must be a non-empty report-schedule id",
      field: "scheduleId",
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_label: ENTITY_LABEL, schedule_handle: input.scheduleId },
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

export function deleteReportScheduleResponseFormatter(
  result: DeleteReportScheduleOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: deleting report schedule ${result.scheduleId} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was deleted.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Deletion of report schedule ${result.scheduleId} cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Report schedule deleted: ${result.scheduleId} (TTD keeps it, disabled)\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const deleteReportScheduleTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DeleteReportScheduleInputSchema,
  outputSchema: DeleteReportScheduleOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "delete_report_schedule",
      operation: ["delete_schedule"],
      // Effect-class: report schedules have no canonical ad-entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.delete_report_schedule.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Delete a report schedule",
      input: {
        scheduleId: "abc123-def456",
      },
    },
  ],
  logic: deleteReportScheduleLogic,
  responseFormatter: deleteReportScheduleResponseFormatter,
  // A refusal's evidence carries the platform's own error message.
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
