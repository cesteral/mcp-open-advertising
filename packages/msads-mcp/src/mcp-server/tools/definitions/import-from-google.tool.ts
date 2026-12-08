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
  writeOutcomeUnknown,
  markUpstreamRecords,
} from "@cesteral/shared";
import {
  attachMsAdsWriteFailureOutcome,
  singleRequestTrackingId,
} from "../../../services/msads/write-outcome.js";
import type { WriteOutcome } from "@cesteral/shared";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  DispatchedCapability,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "msads_import_from_google";
const TOOL_TITLE = "Import from Google Ads";
const TOOL_DESCRIPTION = `Import campaigns from Google Ads into Microsoft Advertising using the ImportJobs API.

This is a Microsoft Ads-specific feature that allows migrating Google Ads campaigns, ad groups, ads, and keywords into your Microsoft Ads account.

Operations:
- create: Create a new import job — \`{ ImportJobs: [{ Type: "GoogleImportJob", Name, GoogleAccountId, CredentialId }] }\`. GoogleAccountId is the numeric Google Ads customer ID (a long, no dashes); Name and CredentialId are required. The CredentialId authorizes Microsoft Advertising to read the Google Ads account and is obtained through the Microsoft Advertising UI's Google sign-in, not through this tool. One GoogleImportJob per call.
- getStatus: Check import job status — \`{ ImportJobIds: [...], ImportType: "GoogleImportJob" }\`
- getResults: Get import job results — \`{ ImportJobIds: [...], ImportType: "GoogleImportJob" }\``;

export const ImportFromGoogleInputSchema = z
  .object({
    operation: z
      .enum(["create", "getStatus", "getResults"])
      .describe("Import operation to perform"),
    data: z
      .record(z.string(), z.unknown())
      .describe(
        'Operation data — for create: { ImportJobs: [GoogleImportJob] }; for getStatus/getResults: { ImportJobIds, ImportType: "GoogleImportJob" }'
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` without calling the Microsoft Ads API. Nothing is imported."
      ),
  })
  .describe("Parameters for Google Ads import");

export const ImportFromGoogleOutputSchema = z
  .object({
    result: z.record(z.string(), z.any()).optional(),
    operation: z.string(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was imported."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `import_job_managed` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; a Google Ads import is not a canonical entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did. `create` only submits an asynchronous import job: whatever Microsoft Ads answers, the import itself is not confirmed by this call, so a submitted job is `unknown` (read getStatus / getResults for the import's result) and a failure before any request is `refused` (with `pre_dispatch` evidence). Present on every answer of a `create`, error answers included; absent on a dry run and on getStatus / getResults, which write nothing. `operationId` is the TrackingId when Microsoft gave one."
      ),
  })
  .describe("Import operation result");

type ImportFromGoogleInput = z.infer<typeof ImportFromGoogleInputSchema>;
type ImportFromGoogleOutput = z.infer<typeof ImportFromGoogleOutputSchema>;

/**
 * REST routes per the v13 docs' "Request Url" sections: AddImportJobs → POST
 * /ImportJobs, GetImportJobsByIds → POST /ImportJobs/QueryByIds,
 * GetImportResults → POST /ImportResults/Query. AddImportJobs returns
 * `ImportJobIds` (null for a rejected job) plus `PartialErrors`.
 */
const OPERATION_PATHS: Record<string, string> = {
  create: "/ImportJobs",
  getStatus: "/ImportJobs/QueryByIds",
  getResults: "/ImportResults/Query",
};

export async function importFromGoogleLogic(
  input: ImportFromGoogleInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ImportFromGoogleOutput> {
  // Effect-class write: a Google Ads import is not a canonical entity.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      operation: input.operation,
      timestamp: new Date().toISOString(),
      dryRun: assertGovernedEffectDryRun(
        {
          wouldSucceed: true,
          validationErrors: [],
          validationSource: "symbolic",
          expectedEffectSource: "symbolic",
          expectedEffect: {
            effectKind: "import_job_managed",
            summary: { operation: input.operation },
          },
        },
        TOOL_NAME,
        { requiresValidation: true, requiresSimulation: true }
      ),
      dispatchedCapability,
    };
  }

  // The write outcome (#422, #444): a failure before the request is a refusal
  // with evidence; a failure of the request is classified by what Microsoft Ads
  // answered (docs/write-outcome.md). `create` only SUBMITS an asynchronous
  // import job, so even an accepted submission is `unknown`: only getStatus /
  // getResults can confirm what the import did. getStatus and getResults write
  // nothing and state no outcome. The try ends at the request.
  let dispatched = false;
  let since = 0;
  let result: Record<string, unknown>;
  let counts: Record<string, number | boolean> = {};
  let writeOutcome: WriteOutcome | undefined;
  try {
    const { msadsService } = resolveSessionServices(sdkContext);

    const path = OPERATION_PATHS[input.operation];
    if (!path) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Unknown import operation: ${input.operation}`
      );
    }

    // `create` goes through the PartialErrors mapping: a rejected job (null id
    // and/or PartialErrors on an HTTP 200) throws instead of reporting success.
    if (input.operation === "create") {
      dispatched = true;
      since = markUpstreamRecords();
      const batch = await msadsService.executeOperation(path, input.data, context, "POST", {
        operation: "create import job",
        entityLabel: "Google import jobs",
        itemsField: "ImportJobs",
        idsField: "ImportJobIds",
      });
      result = {
        ...(batch.response && typeof batch.response === "object"
          ? (batch.response as Record<string, unknown>)
          : {}),
        itemFailures: batch.failures,
      };
      counts = {
        requested: batch.requested,
        succeeded: batch.succeeded,
        failed: batch.failed,
        partial_success: batch.failed > 0,
      };
      writeOutcome = writeOutcomeUnknown(
        batch.failed > 0
          ? `${batch.failed} of ${batch.requested} import job(s) were listed in PartialErrors; the rest were submitted, and an import job runs asynchronously, so none is confirmed until getStatus / getResults say so`
          : "The import job was submitted. It runs asynchronously: this answer does not confirm what the import did, so read getStatus / getResults",
        singleRequestTrackingId(since)
      );
    } else {
      dispatched = true;
      since = markUpstreamRecords();
      result = (await msadsService.executeOperation(path, input.data, context)) as Record<
        string,
        unknown
      >;
    }
  } catch (error) {
    throw attachMsAdsWriteFailureOutcome(error, { dispatched, sinceRecord: since });
  }

  // Effect summary carries audit identity only — never the raw import config.
  const effect: EffectResult = {
    effectKind: "import_job_managed",
    summary: { operation: input.operation, ...counts },
  };

  return {
    result,
    operation: input.operation,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    ...(writeOutcome ? { writeOutcome } : {}),
  };
}

export function importFromGoogleResponseFormatter(
  result: ImportFromGoogleOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: Google Ads import ${result.operation} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was imported.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Google Ads import ${result.operation} completed\n\nResult:\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const importFromGoogleTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ImportFromGoogleInputSchema,
  outputSchema: ImportFromGoogleOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "import_from_google",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.import_from_google.v1",
      // States what the write did on every answer of a `create` (#422); getStatus / getResults state none.
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Create Google Ads import job",
      input: {
        operation: "create",
        data: {
          ImportJobs: [
            {
              Type: "GoogleImportJob",
              Name: "Import from Google Ads",
              GoogleAccountId: 1234567890,
              CredentialId: "<CredentialId from the Microsoft Advertising UI Google sign-in>",
            },
          ],
        },
      },
    },
  ],
  logic: importFromGoogleLogic,
  responseFormatter: importFromGoogleResponseFormatter,
  // result is the raw ImportJobs/ImportResults response (job status, imported entity names, per-item error text), printed in block 0. dryRun is symbolic over caller input.
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
