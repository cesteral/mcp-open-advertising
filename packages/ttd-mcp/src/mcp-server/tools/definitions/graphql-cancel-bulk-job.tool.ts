// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { TtdService } from "../../../services/ttd/ttd-service.js";
import {
  McpError,
  JsonRpcErrorCode,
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
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import {
  MUTATION_ERROR_SELECTION,
  bulkJobIdLiteral,
  describePayloadErrors,
  classifyBulkJobStatus,
} from "../utils/graphql-bulk-job.js";

const TOOL_NAME = "ttd_graphql_cancel_bulk_job";
const TOOL_TITLE = "TTD GraphQL Cancel Bulk Job";
const TOOL_DESCRIPTION = `Cancel a running bulk GraphQL **query** job.

### ⚠️ Mutation jobs are NON-CANCELABLE
This tool only works for bulk query jobs submitted via \`ttd_graphql_query_bulk\`. Bulk mutation jobs submitted via \`ttd_graphql_mutation_bulk\` cannot be cancelled — the API will return an error if you attempt to cancel one.`;

// basis: TTD's GraphQL "Bulk operations" page
// (https://open.thetradedesk.com/advertiser/docsApp/Foundations/resources/doc/GqlBulkOperations,
// read 2026-10-01 for #262 and recorded in platform-facts.json
// `ttd.bulk_mutation_limits`, status verified) cancels a query job as
// `cancelBulkJob(input: { jobId: 123 }) { data { id } }`: an inline input object
// with the job id as an integer literal, selecting only `id`. The page never
// names the input type, so none is guessed (this used to declare
// `$input: CancelBulkJobInput!`, which fails validation if TTD's type has any
// other name) and the id is written as the literal `bulkJobIdLiteral` builds for
// the poll. `status` is not in the example's selection, so it is not asked of the
// payload; it is read afterwards from the documented `bulkJob` poll fields.
// `errors` keeps the payload-error selection this server uses for every bulk-job
// mutation (TTD's mutation payload convention, TTD GraphQL API docs
// "Mutation Errors"), so a refused cancel is reported by TTD's own message.
function cancelBulkJobMutation(jobId: string): string {
  return `mutation CancelBulkJob {
  cancelBulkJob(input: { jobId: ${bulkJobIdLiteral(jobId)} }) {
    data {
      id
    }
    ${MUTATION_ERROR_SELECTION}
  }
}`;
}

// A subset of TTD's documented poll selection (`bulkJob(id: 123) { id ... status
// ... }`, same page; fact `ttd.bulk_job_poll_fields`), used to report the job's
// status after the cancel.
function bulkJobStatusQuery(jobId: string): string {
  return `query BulkJobStatus {
  bulkJob(id: ${bulkJobIdLiteral(jobId)}) {
    __typename
    id
    status
  }
}`;
}

export const GraphqlCancelBulkJobInputSchema = z
  .object({
    jobId: z
      .string()
      .min(1)
      .describe("Bulk job ID to cancel (query jobs only — mutation jobs are non-cancelable)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the cancellation and returns an EffectDryRunResult under `dryRun` (expected effect = the job would be cancelled) without calling the TTD API. The job is not cancelled."
      ),
  })
  .describe("Parameters for cancelling a bulk query job");

export const GraphqlCancelBulkJobOutputSchema = z
  .object({
    jobId: z.string().optional().describe("Cancelled bulk job ID"),
    status: z.string().optional().describe("Job status after cancellation (expected: CANCELLED)"),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The job was not cancelled."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bulk_job_cancelled` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the cancel did: `applied` (TTD answered 200 with the cancelled job and no errors, and a status read afterwards, when it succeeded, did not show a finished job), `refused` (with evidence: a check before any TTD request; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 200 with GraphQL errors or mutation errors, a 200 without the job, a job that reads as already finished). Present on every answer of a real cancel, error answers included; absent on a dry run, which cancels nothing."
      ),
    timestamp: z.string().datetime(),
  })
  .describe("Bulk job cancellation result");

type GraphqlCancelBulkJobInput = z.infer<typeof GraphqlCancelBulkJobInputSchema>;
type GraphqlCancelBulkJobOutput = z.infer<typeof GraphqlCancelBulkJobOutputSchema>;

/**
 * The write outcome (#422): a failure before the TTD request is a refusal with
 * evidence; a request that was sent is classified by what TTD answered
 * (`docs/write-outcome.md`). A dry run writes nothing and states none.
 */
export async function graphqlCancelBulkJobLogic(
  input: GraphqlCancelBulkJobInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GraphqlCancelBulkJobOutput> {
  if (input.dry_run === true) return runGraphqlCancelBulkJob(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runGraphqlCancelBulkJob(input, context, sdkContext, markDispatched)
  );
}

async function runGraphqlCancelBulkJob(
  input: GraphqlCancelBulkJobInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<GraphqlCancelBulkJobOutput> {
  // Effect-class write: cancelling a job has no canonical entity snapshot.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      jobId: input.jobId,
      dryRun: buildCancelEffectDryRun(input.jobId),
      dispatchedCapability,
      timestamp: new Date().toISOString(),
    };
  }

  const { ttdService } = resolveSessionServices(sdkContext);

  markDispatched();
  const result = (await ttdService.graphqlQuery(
    cancelBulkJobMutation(input.jobId),
    undefined,
    context
  )) as Record<string, any>;

  const errors = result.errors ?? result.data?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors.map((e: any) => e.message ?? JSON.stringify(e)).join("; ");
    throw new McpError(JsonRpcErrorCode.InvalidRequest, `GraphQL error: ${messages}`);
  }

  const payload = result.data?.cancelBulkJob ?? result.cancelBulkJob;
  if (!payload) {
    throw new McpError(
      JsonRpcErrorCode.InvalidRequest,
      "GraphQL response contained no cancelBulkJob data"
    );
  }

  const payloadErrors = payload.errors;
  if (Array.isArray(payloadErrors) && payloadErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidRequest,
      `Cannot cancel bulk job: ${describePayloadErrors(payloadErrors)}`,
      { errors: payloadErrors }
    );
  }

  const job = payload.data;
  if (!job) {
    throw new McpError(JsonRpcErrorCode.InvalidRequest, "cancelBulkJob returned no data");
  }

  const jobId = job.id !== undefined && job.id !== null ? String(job.id) : input.jobId;
  const status = await readBulkJobStatus(ttdService, jobId, context);
  const effect: EffectResult = {
    effectKind: "bulk_job_cancelled",
    summary: { job_id: jobId, ...(status !== undefined && { status }) },
  };

  return {
    jobId,
    status,
    effect,
    dispatchedCapability,
    // TTD answered the cancel with the job and no errors. A status read afterwards
    // that shows a finished job means the cancel did not take effect.
    writeOutcome:
      status !== undefined && FINISHED_JOB_OUTCOMES.has(classifyBulkJobStatus(status).outcome)
        ? writeOutcomeUnknown(
            `TTD accepted the cancel, but the job reads as ${status}, so it is not shown to be cancelled`
          )
        : writeOutcomeApplied(),
    timestamp: new Date().toISOString(),
  };
}

const FINISHED_JOB_OUTCOMES: ReadonlySet<string> = new Set([
  "success",
  "partial_success",
  "failure",
]);

/**
 * The job's status after a successful cancel, from the documented `bulkJob`
 * poll. The cancel has already happened, so a failed or empty read leaves the
 * status unreported instead of failing the call.
 */
async function readBulkJobStatus(
  ttdService: Pick<TtdService, "graphqlQuery">,
  jobId: string,
  context: RequestContext
): Promise<string | undefined> {
  try {
    const result = (await ttdService.graphqlQuery(
      bulkJobStatusQuery(jobId),
      undefined,
      context
    )) as Record<string, any> | undefined;
    const status = (result?.data?.bulkJob ?? result?.bulkJob)?.status;
    return typeof status === "string" && status.length > 0 ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Symbolic effect dry-run for `graphql_cancel_bulk_job`. TTD exposes no
 * cancellation preview, so validation is symbolic (the job id is required by the
 * input schema). The projected effect is the cancellation of the job. Pure (no
 * I/O) — whether the job is actually cancellable is only known on execute.
 */
function buildCancelEffectDryRun(jobId: string): EffectDryRunResult {
  const expectedEffect: EffectResult = {
    effectKind: "bulk_job_cancelled",
    summary: { job_id: jobId },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: true,
      validationErrors: [],
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function graphqlCancelBulkJobResponseFormatter(
  result: GraphqlCancelBulkJobOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: cancelling bulk job ${result.jobId} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). The job was not cancelled.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk job cancelled.\n\nJob ID: ${result.jobId}\nStatus: ${result.status ?? "not reported (the status read after the cancel failed)"}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const graphqlCancelBulkJobTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GraphqlCancelBulkJobInputSchema,
  outputSchema: GraphqlCancelBulkJobOutputSchema,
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
      contractToolSlug: "graphql_cancel_bulk_job",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["jobId"],
      schemaVersion: 1,
      contractId: "ttd.graphql_cancel_bulk_job.v1",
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
      label: "Cancel a running bulk query job",
      input: {
        jobId: "2989826",
      },
    },
    {
      label: "Cancel a queued bulk query job before it starts",
      input: {
        jobId: "2989827",
      },
    },
  ],
  logic: graphqlCancelBulkJobLogic,
  responseFormatter: graphqlCancelBulkJobResponseFormatter,
  // A refusal's evidence carries the platform's own error message.
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
