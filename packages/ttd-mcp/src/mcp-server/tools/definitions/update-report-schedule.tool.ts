// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  writeOutcomeApplied,
  writeOutcomeUnknown,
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
import { throwIfGraphqlErrors } from "../utils/graphql-errors.js";

const TOOL_NAME = "ttd_update_report_schedule";
const TOOL_TITLE = "Update TTD Report Schedule Status (GraphQL)";
const TOOL_DESCRIPTION = `Enable or disable a TTD report schedule via GraphQL (\`myReportsReportScheduleUpdate\`).

Use this to activate a disabled schedule or disable an active one without deleting it.

**Important:** Only the GraphQL API supports enabling/disabling schedules — the REST API cannot do this.

**Workflow:**
1. Use \`ttd_list_report_schedules\` to find the schedule ID and its current status
2. Call this tool with the schedule ID and the desired new status
3. Use \`ttd_get_report_schedule\` to confirm the status change

**Tips:**
- Set \`status: "DISABLED"\` to pause a schedule without losing its configuration
- Set \`status: "ACTIVE"\` to resume a previously disabled schedule
- \`ttd_delete_report_schedule\` also only disables: TTD does not remove schedules`;

const EFFECT_KIND = "report_schedule_saved";
const ENTITY_LABEL = "report_schedule";

export const UpdateReportScheduleInputSchema = z
  .object({
    scheduleId: z.string().min(1).describe("ID of the report schedule to enable or disable"),
    status: z.enum(["ACTIVE", "DISABLED"]).describe("New status for the schedule"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be schedule update) without calling the TTD API. Nothing is changed."
      ),
  })
  .describe("Parameters for updating a TTD report schedule status");

export const UpdateReportScheduleOutputSchema = z
  .object({
    scheduleId: z.string().describe("ID of the updated report schedule (echoed from input)"),
    status: z.string().optional().describe("New status returned by TTD after the update"),
    errors: z
      .array(z.object({ field: z.string().optional(), message: z.string() }))
      .optional()
      .describe("Mutation errors from TTD"),
    rawResponse: z.record(z.string(), z.unknown()).optional(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `report_schedule_saved` + scalar audit summary). Present on a successful execute (no mutation errors). Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `update_schedule` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the update did: `applied` (TTD answered 200 with the schedule's status and no errors), `refused` (with evidence: a check before any TTD request; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 200 with GraphQL errors or mutation errors, a 200 without the schedule's status). Present on every answer of a real update, error answers included; absent on a dry run, which changes nothing."
      ),
  })
  .describe("Result of report schedule status update");

type UpdateReportScheduleInput = z.infer<typeof UpdateReportScheduleInputSchema>;
type UpdateReportScheduleOutput = z.infer<typeof UpdateReportScheduleOutputSchema>;

const UPDATE_REPORT_SCHEDULE_MUTATION = `mutation UpdateReportSchedule($input: MyReportsReportScheduleUpdateInput!) {
  myReportsReportScheduleUpdate(input: $input) {
    data {
      status
    }
    errors {
      __typename
      ... on MutationError {
        field
        message
      }
    }
  }
}`;

/**
 * The write outcome (#422): a failure before the TTD request is a refusal with
 * evidence; a request that was sent is classified by what TTD answered
 * (`docs/write-outcome.md`). A dry run writes nothing and states none.
 */
export async function updateReportScheduleLogic(
  input: UpdateReportScheduleInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateReportScheduleOutput> {
  if (input.dry_run === true) return runUpdateReportSchedule(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runUpdateReportSchedule(input, context, sdkContext, markDispatched)
  );
}

async function runUpdateReportSchedule(
  input: UpdateReportScheduleInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<UpdateReportScheduleOutput> {
  // Effect-class write: a report schedule is not a canonical ad entity, so there
  // is no entity snapshot. The capability is `update_schedule` with a null kind.
  const dispatchedCapability: DispatchedCapability = {
    operation: "update_schedule",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect
  // (a report-schedule update). No API call.
  if (input.dry_run === true) {
    const dryRun = buildEffectDryRun(input);
    return {
      scheduleId: input.scheduleId,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const { ttdService } = resolveSessionServices(sdkContext);

  const variables = {
    input: {
      reportScheduleId: input.scheduleId,
      status: input.status,
    },
  };

  markDispatched();
  const raw = (await ttdService.graphqlQuery(
    UPDATE_REPORT_SCHEDULE_MUTATION,
    variables,
    context
  )) as Record<string, unknown>;

  throwIfGraphqlErrors(raw, "GraphQL error updating report schedule");

  const gqlData = (raw.data as Record<string, unknown> | undefined) ?? {};
  const mutationResult =
    (gqlData.myReportsReportScheduleUpdate as Record<string, unknown> | undefined) ?? {};
  const scheduleData = (mutationResult.data as Record<string, unknown> | undefined) ?? {};
  const errors = mutationResult.errors as Array<{ field?: string; message: string }> | undefined;

  // Only emit the effect identity when the mutation reported no user errors —
  // a returned errors[] means the schedule was not updated.
  const effect: EffectResult | undefined = errors?.length
    ? undefined
    : {
        effectKind: EFFECT_KIND,
        summary: { entity_label: ENTITY_LABEL, schedule_handle: input.scheduleId },
      };

  return {
    scheduleId: input.scheduleId,
    status: scheduleData.status as string | undefined,
    errors: errors?.length ? errors : undefined,
    rawResponse: raw as Record<string, unknown>,
    timestamp: new Date().toISOString(),
    ...(effect ? { effect } : {}),
    dispatchedCapability,
    writeOutcome:
      !errors?.length && typeof scheduleData.status === "string" && scheduleData.status !== ""
        ? writeOutcomeApplied()
        : writeOutcomeUnknown(
            "TTD answered 200 without confirming the update (mutation errors, or no schedule status)"
          ),
  };
}

/**
 * Symbolic effect dry-run for `update_report_schedule`. Validates the request
 * (scheduleId non-empty — guards against whitespace-only ids Zod's `.min(1)`
 * admits; status is a closed enum Zod already enforces) and projects the
 * would-be effect. TTD has no native validate/preview, so both axes are
 * symbolic. Pure (no I/O).
 */
function buildEffectDryRun(input: UpdateReportScheduleInput): EffectDryRunResult {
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

export function updateReportScheduleResponseFormatter(
  result: UpdateReportScheduleOutput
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
          `Dry run: updating report schedule ${result.scheduleId} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was changed.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }

  if (result.errors?.length) {
    return [
      {
        type: "text" as const,
        text:
          `Report schedule update failed:\n\n` +
          result.errors.map((e) => `- ${e.field ? `${e.field}: ` : ""}${e.message}`).join("\n") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }

  if (result.status) {
    return [
      {
        type: "text" as const,
        text:
          `Report schedule \`${result.scheduleId}\` is now \`${result.status}\`.\n\n` +
          `Use \`ttd_list_report_schedules\` to view all schedules.\n\n` +
          `Timestamp: ${result.timestamp}`,
      },
    ];
  }

  return [
    {
      type: "text" as const,
      text: `Report schedule update result:\n\n${JSON.stringify(result.rawResponse, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const updateReportScheduleTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UpdateReportScheduleInputSchema,
  outputSchema: UpdateReportScheduleOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "update_report_schedule",
      operation: ["update_schedule"],
      // Effect-class: report schedules have no canonical ad-entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.update_report_schedule.v1",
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
      label: "Disable an active report schedule",
      input: {
        scheduleId: "sched-abc123",
        status: "DISABLED",
      },
    },
    {
      label: "Re-enable a disabled report schedule",
      input: {
        scheduleId: "sched-abc123",
        status: "ACTIVE",
      },
    },
  ],
  logic: updateReportScheduleLogic,
  responseFormatter: updateReportScheduleResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.errors", "$.rawResponse", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
