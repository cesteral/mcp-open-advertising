// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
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
  QUERY_BULK_ERROR_SELECTION,
  describePayloadErrors,
  inspectBulkMutation,
} from "../utils/graphql-bulk-job.js";

const TOOL_NAME = "ttd_graphql_query_bulk";
const TOOL_TITLE = "TTD GraphQL Query Bulk";
const TOOL_DESCRIPTION = `Submit a bulk GraphQL query job to The Trade Desk (\`createQueryBulk\`).

Runs a GraphQL query as an async bulk job and returns a job ID. Poll the job with \`ttd_graphql_bulk_job\` until it reports \`terminal: true\`. Jobs can end SUCCESS, PARTIAL_SUCCESS, FAILURE or CANCELLED.

**Omit \`variables\`** to submit exactly what TTD documents: \`createQueryBulk(input: { query })\`, with any IDs written into the query itself. TTD's published samples and its Workflows SDKs (Python, Go, Java) all submit a query this way.

> **Unverified:** with \`variables\`, this tool also sends them as \`queryVariables\` (one JSON-encoded string) so the query runs once per variable set. No TTD source shows that field, so it may be rejected.

### Constraints
- **Concurrency:** max 10 active jobs / 20 queued jobs per partner
- **Result:** a JSON GraphQL response file (not CSV). Fetch its URL from \`ttd_graphql_bulk_job\` with a plain HTTP GET. Do not use \`ttd_download_report\`, which only parses CSV. The URL expires after 1 hour.

### Example
\`\`\`graphql
query Advertiser($id: ID!) {
  advertiser(id: $id) {
    name
    totalCampaignChannelCount
  }
}
\`\`\`
With variables (the unverified binding above): \`[{ "id": "adv1" }, { "id": "adv2" }, { "id": "adv3" }]\``;

const CREATE_QUERY_BULK_MUTATION = `mutation CreateQueryBulk($input: CreateQueryBulkInput!) {
  createQueryBulk(input: $input) {
    data {
      id
      status
    }
    ${QUERY_BULK_ERROR_SELECTION}
  }
}`;

export const GraphqlQueryBulkInputSchema = z
  .object({
    query: z
      .string()
      .min(1)
      .describe("GraphQL query string. Without `variables`, write the IDs into the query itself."),
    variables: z
      .array(z.record(z.string(), z.any()))
      .min(1)
      .optional()
      .describe(
        "Optional variable sets, one per entity. Sent as `queryVariables`, which no TTD source shows (unverified). Omit it to send TTD's documented `{ query }` input only."
      ),
    betaFeatures: z
      .string()
      .optional()
      .describe("Optional TTD-GQL-Beta header value to enable beta GraphQL features"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the bulk job request and returns an EffectDryRunResult under `dryRun` (expected effect = a bulk query job over N variable sets) without submitting the job. No job is created."
      ),
  })
  .superRefine((data, ctx) => {
    // A query job is for queries. A mutation submitted here would run once per
    // variable set with none of ttd_graphql_mutation_bulk's guards (#231).
    if (inspectBulkMutation(data.query).operations > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["query"],
        message:
          "ttd_graphql_query_bulk runs queries only; this document defines a mutation. Bulk " +
          "mutations go through ttd_graphql_mutation_bulk, which is sandbox-only and capped " +
          "because a mutation job has never been run against TTD and cannot be cancelled (#231).",
      });
    }
  })
  .describe("Parameters for submitting a bulk GraphQL query job");

export const GraphqlQueryBulkOutputSchema = z
  .object({
    jobId: z.string().optional().describe("Bulk job ID for polling status"),
    status: z
      .string()
      .optional()
      .describe(
        "Job status at submission (normally QUEUED). Poll with ttd_graphql_bulk_job; terminal statuses are SUCCESS, PARTIAL_SUCCESS, FAILURE, CANCELLED."
      ),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No job was submitted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bulk_job_submitted` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the submission did: `applied` (TTD answered 200 with the new job's id and status and no errors), `refused` (with evidence: a check before any TTD request; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 200 with GraphQL errors or mutation errors, a 200 without the job). Present on every answer of a real submission, error answers included; absent on a dry run, which submits nothing."
      ),
    timestamp: z.string().datetime(),
  })
  .describe("Bulk query job submission result");

type GraphqlQueryBulkInput = z.infer<typeof GraphqlQueryBulkInputSchema>;
type GraphqlQueryBulkOutput = z.infer<typeof GraphqlQueryBulkOutputSchema>;

function extractBulkJobOrThrow(
  result: Record<string, any>,
  mutationName: string
): { id: string; status: string } {
  const errors = result.errors ?? result.data?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors.map((e: any) => e.message ?? JSON.stringify(e)).join("; ");
    throw new McpError(
      JsonRpcErrorCode.InvalidRequest,
      `TTD GraphQL bulk request failed: ${messages}`,
      { errors }
    );
  }

  const payload = result.data?.[mutationName] ?? result[mutationName];
  const payloadErrors = payload?.errors;
  if (Array.isArray(payloadErrors) && payloadErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidRequest,
      `TTD GraphQL bulk request failed: ${describePayloadErrors(payloadErrors)}`,
      { errors: payloadErrors }
    );
  }

  const job = payload?.data;
  if (!job?.id || !job?.status) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      `TTD GraphQL bulk response did not include ${mutationName}.data.id/status`,
      { result }
    );
  }

  return { id: String(job.id), status: String(job.status) };
}

/**
 * The write outcome (#422): a failure before the TTD request is a refusal with
 * evidence; a request that was sent is classified by what TTD answered
 * (`docs/write-outcome.md`). A dry run writes nothing and states none.
 */
export async function graphqlQueryBulkLogic(
  input: GraphqlQueryBulkInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GraphqlQueryBulkOutput> {
  if (input.dry_run === true) return runGraphqlQueryBulk(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runGraphqlQueryBulk(input, context, sdkContext, markDispatched)
  );
}

async function runGraphqlQueryBulk(
  input: GraphqlQueryBulkInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<GraphqlQueryBulkOutput> {
  // Effect-class write: a bulk job submission has no canonical entity snapshot.
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      dryRun: buildQueryBulkEffectDryRun(input),
      dispatchedCapability,
      timestamp: new Date().toISOString(),
    };
  }

  const { ttdService } = resolveSessionServices(sdkContext);

  // Documented shape: TTD's samples (thetradedesk/platform, e.g.
  // Python/FirstPartyData/GetAdvertiserFirstPartyDataBatchedGQL.py:99-104 and
  // Python/ThirdPartyData/GetAllThirdPartyDataForPartnerWithCallbackGQL.py:112-123)
  // send `createQueryBulk(input: { query })`, and the Workflows SDKs' query-job
  // input (Python graphqlqueryjobinput.py, Go graphqlqueryjobinput.go) has
  // `query` plus an optional callback and nothing else. `queryVariables` is
  // UNVERIFIED and is sent only when the caller passes variables.
  const variables = {
    input: {
      query: input.query,
      ...(input.variables ? { queryVariables: JSON.stringify(input.variables) } : {}),
    },
  };

  markDispatched();
  const result = (await ttdService.graphqlQuery(CREATE_QUERY_BULK_MUTATION, variables, context, {
    betaFeatures: input.betaFeatures,
  })) as Record<string, any>;

  const job = extractBulkJobOrThrow(result, "createQueryBulk");

  // Effect summary carries audit identity only (job id/status + count) — never
  // the raw query string or variable sets.
  const effect: EffectResult = {
    effectKind: "bulk_job_submitted",
    summary: {
      job_kind: "query",
      job_id: job.id,
      status: job.status,
      variable_sets: input.variables?.length ?? 0,
    },
  };

  return {
    jobId: job.id,
    status: job.status,
    effect,
    dispatchedCapability,
    // `extractBulkJobOrThrow` returned only for a 200 with no errors and the job's id and status.
    writeOutcome: writeOutcomeApplied(),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Symbolic effect dry-run for `graphql_query_bulk`. TTD has no native bulk-job
 * preview, so validation is symbolic: the query must be non-empty and, when
 * given, `variables` must hold at least one set (both enforced by the input
 * schema, so a well-formed call always passes). The projected effect is a bulk
 * query job over the supplied variable sets (0 when the query carries its own
 * IDs). Pure (no I/O); never includes the raw query.
 */
function buildQueryBulkEffectDryRun(input: GraphqlQueryBulkInput): EffectDryRunResult {
  const expectedEffect: EffectResult = {
    effectKind: "bulk_job_submitted",
    summary: { job_kind: "query", variable_sets: input.variables?.length ?? 0 },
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

export function graphqlQueryBulkResponseFormatter(
  result: GraphqlQueryBulkOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    const n = result.dryRun.expectedEffect?.summary.variable_sets ?? 0;
    return [
      {
        type: "text" as const,
        text: `Dry run: bulk query job over ${n} variable set(s) ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No job was submitted.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk query job submitted.\n\nJob ID: ${result.jobId}\nStatus: ${result.status}\n\nUse \`ttd_graphql_bulk_job\` with jobId "${result.jobId}" to poll for completion.\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const graphqlQueryBulkTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GraphqlQueryBulkInputSchema,
  outputSchema: GraphqlQueryBulkOutputSchema,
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
      contractToolSlug: "graphql_query_bulk",
      operation: ["bulk_job"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.graphql_query_bulk.v1",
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
      label: "Bulk query a partner's third-party data (TTD's documented query-only shape)",
      input: {
        query:
          'query { partner(id: "ptn123abc") { thirdPartyData { nodes { id name providerId buyable fullPath } } } }',
      },
    },
    {
      label: "Bulk query details for multiple advertisers",
      input: {
        query:
          "query GetAdvertiser($id: ID!) { advertiser(id: $id) { id name status totalCampaignChannelCount } }",
        variables: [{ id: "adv123abc" }, { id: "adv456def" }, { id: "adv789ghi" }],
      },
    },
    {
      label: "Bulk query campaign budget and pacing for multiple campaigns",
      input: {
        query:
          "query GetCampaign($id: ID!) { campaign(id: $id) { id name budget { amount currencyCode } pacingMode availability } }",
        variables: [{ id: "camp456def" }, { id: "camp789ghi" }, { id: "camp012jkl" }],
      },
    },
  ],
  logic: graphqlQueryBulkLogic,
  responseFormatter: graphqlQueryBulkResponseFormatter,
  // A refusal's evidence carries the platform's own error message.
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
