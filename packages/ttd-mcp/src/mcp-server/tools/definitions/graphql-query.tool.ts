// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { createHash } from "node:crypto";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  McpError,
  JsonRpcErrorCode,
  elicitIrreversibleOperationConfirmation,
  irreversibleNotConfirmedError,
  spillJson,
  formatBoundedText,
  EffectResultSchema,
  DispatchedCapabilitySchema,
  type SpillResult,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import {
  outcomeOfGraphqlMutationAnswer,
  ttdWriteOutcomeOptions,
} from "../../../services/ttd/write-outcome.js";
import { bulkJobSubmissionFields } from "../utils/graphql-bulk-job.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  DispatchedCapability,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_graphql_query";
const TOOL_TITLE = "TTD GraphQL Query";
const TOOL_DESCRIPTION = `Execute a GraphQL query or mutation against The Trade Desk's GraphQL API.

This is a passthrough tool that accepts any valid TTD GraphQL query/mutation, enabling:
- **Deep nested queries** — fetch advertiser → campaigns → ad groups → audiences in one call
- **Rich entity model** — access fields not available in REST (audience uniques, decision scores, etc.)
- **Mutations** — create/update entities with the full TTD GraphQL schema

### Example Query
\`\`\`graphql
query Advertiser($id: ID!) {
  advertiser(id: $id) {
    name
    totalCampaignChannelCount
    vettingStatus
  }
}
\`\`\`

Refer to the TTD Partner Portal GraphQL documentation for the full schema.`;

export const GraphqlQueryInputSchema = z
  .object({
    query: z.string().min(1).describe("GraphQL query or mutation string"),
    variables: z
      .record(z.string(), z.any())
      .optional()
      .describe("GraphQL variables (key-value object)"),
    betaFeatures: z
      .string()
      .optional()
      .describe("Optional TTD-GQL-Beta header value to enable beta GraphQL features"),
  })
  .describe("Parameters for executing a TTD GraphQL query");

const SpillSchema = z
  .object({
    bucket: z.string(),
    objectName: z.string(),
    bytes: z.number(),
    signedUrl: z.string(),
    expiresAt: z.string(),
    mimeType: z.string(),
  })
  .partial()
  .extend({ error: z.string().optional() });

export const GraphqlQueryOutputSchema = z
  .object({
    data: z.any().describe("GraphQL response data"),
    errors: z.array(z.record(z.string(), z.any())).optional().describe("GraphQL errors, if any"),
    spill: SpillSchema.optional().describe(
      "Spill metadata when the response was too large to inline. Set when REPORT_SPILL_BUCKET is configured and the body exceeds the byte threshold."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `graphql_executed` + scalar audit summary: the query fingerprint hash and whether the response carried GraphQL errors). The raw query/variables are never copied into the summary — only the hash. Present on every successful call."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; an arbitrary GraphQL passthrough has no canonical entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "Stated only for a document that defines a mutation (a query writes nothing and states none): `applied` (TTD answered 200 with mutation data and no errors), `refused` (with evidence: a declined confirmation or a bulk-job document refused before any TTD request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 200 with errors or partial or null data)."
      ),
    timestamp: z.string().datetime(),
  })
  .describe("GraphQL query result");

type GraphqlInput = z.infer<typeof GraphqlQueryInputSchema>;
type GraphqlOutput = z.infer<typeof GraphqlQueryOutputSchema>;

function fingerprintQuery(input: GraphqlInput): string {
  const hash = createHash("sha256")
    .update(input.query)
    .update("\0")
    .update(JSON.stringify(input.variables ?? {}))
    .digest("hex")
    .slice(0, 12);
  return `gql-${hash}`;
}

/**
 * The named operations of a document that defines a mutation, or null when it
 * defines none. Block strings, strings and comments are blanked first, so the
 * word inside them does not count. It errs towards "mutation": a false positive
 * costs one confirmation.
 */
export function mutationOperations(query: string): string[] | null {
  const code = query
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/#[^\n]*/g, "");
  if (!/(^|[^\w$])mutation\b/.test(code)) return null;
  return [...code.matchAll(/(?:^|[^\w$])mutation\s+([A-Za-z_]\w*)/g)].map((m) => m[1]!);
}

type GraphqlResult = GraphqlOutput & { _spillResult?: SpillResult; _fullText?: string };

/**
 * The write outcome (#422): a document that defines a mutation states one (a
 * failure before the request is a refusal with evidence; a 200 is `applied` only
 * with mutation data and no errors, else `unknown`). A query writes nothing and
 * states none.
 */
export async function graphqlQueryLogic(
  input: GraphqlInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GraphqlResult> {
  const isMutation =
    mutationOperations(input.query) !== null || bulkJobSubmissionFields(input.query).length > 0;
  if (!isMutation) return runGraphqlQuery(input, context, sdkContext, () => 0, false);
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runGraphqlQuery(input, context, sdkContext, markDispatched, true)
  );
}

async function runGraphqlQuery(
  input: GraphqlInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number,
  statesOutcome: boolean
): Promise<GraphqlResult> {
  const { ttdService } = resolveSessionServices(sdkContext);

  // Bulk jobs go through their own tools. Sent through this passthrough, a
  // createMutationBulk job would skip ttd_graphql_mutation_bulk's sandbox gate
  // and input cap: up to 1000 untested, non-cancellable mutations (#231).
  const bulkFields = bulkJobSubmissionFields(input.query);
  if (bulkFields.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `ttd_graphql_query does not submit bulk jobs (${bulkFields.join(", ")}). Use ` +
        "ttd_graphql_mutation_bulk for createMutationBulk and ttd_graphql_query_bulk for " +
        "createQueryBulk: a bulk mutation job cannot be cancelled and has never been run " +
        "against TTD, so it is only submitted with that tool's sandbox gate and input cap (#231)."
    );
  }

  // A query changes nothing and does not prompt. A mutation is free-form: this
  // server cannot tell a create from a bidListDelete, and no tool reverses a
  // delete or archive, so every mutation is confirmed as irreversible.
  const mutations = mutationOperations(input.query);
  if (mutations) {
    const confirmed = await elicitIrreversibleOperationConfirmation({
      action: "You are about to run a GraphQL mutation against The Trade Desk.",
      consequence:
        "This server cannot tell what a free-form mutation changes. It may delete or archive " +
        "entities, which no tool on this server can reverse, so every mutation is confirmed as irreversible.",
      impactPreview: mutations.length > 0 ? mutations.map((name) => `mutation ${name}`) : undefined,
      confirmTitle: "Confirm GraphQL mutation",
      confirmDescription: "Run this GraphQL mutation",
      sdkContext,
    });
    if (!confirmed) throw irreversibleNotConfirmedError("the GraphQL mutation");
  }

  markDispatched();
  const result = (await ttdService.graphqlQuery(input.query, input.variables, context, {
    betaFeatures: input.betaFeatures,
  })) as Record<string, unknown>;

  // A fully failed operation answers `{ data: null, errors: [...] }` (GraphQL
  // spec); only fall back to the whole body when it has no `data` key at all.
  // `result.data ?? result` turned a null `data` into the envelope, so the
  // formatter printed the errors twice.
  const data = "data" in result ? result.data : result;
  const errors = result.errors as Record<string, any>[] | undefined;

  // Try spill if bucket is configured and body exceeds threshold.
  const spillResult = await spillJson({
    value: { data, errors },
    server: "ttd",
    objectId: fingerprintQuery(input),
    sessionId: sdkContext?.sessionId,
  });

  // Effect-class write: an arbitrary GraphQL passthrough (query OR mutation) has
  // no canonical entity snapshot. The token binds the exact query+variables via
  // actionHash; the effect summary carries only the fingerprint hash and an
  // error flag — never the raw query/variables (redaction by construction).
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };
  const effect: EffectResult = {
    effectKind: "graphql_executed",
    summary: {
      fingerprint: fingerprintQuery(input),
      has_errors: Array.isArray(errors) && errors.length > 0,
    },
  };

  const out: GraphqlOutput & { _spillResult?: SpillResult; _fullText?: string } = {
    data,
    errors,
    effect,
    dispatchedCapability,
    ...(statesOutcome ? { writeOutcome: outcomeOfGraphqlMutationAnswer(result) } : {}),
    timestamp: new Date().toISOString(),
  };
  if ("spilled" in spillResult && spillResult.spilled) {
    out.spill = {
      bucket: spillResult.bucket,
      objectName: spillResult.objectName,
      bytes: spillResult.bytes,
      signedUrl: spillResult.signedUrl,
      expiresAt: spillResult.expiresAt,
      mimeType: spillResult.mimeType,
    };
  } else if ("error" in spillResult) {
    out.spill = { error: spillResult.error };
  }

  // Stash the spill outcome on the result object so the formatter can use it
  // without re-running spillJson. These fields are stripped from the output
  // schema so they never reach the client; they're a logic→formatter channel.
  Object.defineProperty(out, "_spillResult", { value: spillResult, enumerable: false });
  return out;
}

export function graphqlQueryResponseFormatter(
  result: GraphqlOutput & { _spillResult?: SpillResult }
): McpTextContent[] {
  const errorInfo = result.errors?.length
    ? `\n\nGraphQL Errors:\n${JSON.stringify(result.errors, null, 2)}`
    : "";
  const fullText = `GraphQL response:\n${JSON.stringify(result.data, null, 2)}${errorInfo}`;

  const spill: SpillResult = result._spillResult ?? { disabled: true, reason: "bucket-not-set" };
  const text =
    formatBoundedText({
      fullText,
      spill,
      bodyLabel: "GraphQL response",
    }) + `\n\nTimestamp: ${result.timestamp}`;

  return [{ type: "text" as const, text }];
}

export const graphqlQueryTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GraphqlQueryInputSchema,
  outputSchema: GraphqlQueryOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      // Arbitrary GraphQL passthrough — the connector cannot statically know
      // whether a given call is a read or a write, nor which entities it
      // touches, so there is nothing meaningful to symbolically validate or
      // simulate. Honestly no dry-run. The token still binds the exact
      // query+variables via actionHash.
      executableArgsExclude: [],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "graphql_query",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "ttd.graphql_query.v1",
      // States what the write did on every answer of a mutation (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: false,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: false,
      requiresSimulation: false,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Query advertiser details",
      input: {
        query: "query GetAdvertiser($id: ID!) { advertiser(id: $id) { id name status } }",
        variables: { id: "adv123abc" },
      },
    },
    {
      label: "List campaigns for an advertiser",
      input: {
        query:
          "query ListCampaigns($advertiserId: String!) { campaigns(advertiserId: $advertiserId) { edges { node { id name status budget { amount currencyCode } } } } }",
        variables: { advertiserId: "adv123abc" },
      },
    },
  ],
  logic: graphqlQueryLogic,
  responseFormatter: graphqlQueryResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.data", "$.errors", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
