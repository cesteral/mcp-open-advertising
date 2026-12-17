// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { assertMsAdsPayloadAccountScope } from "../utils/account-scope.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { MsAdsBatchWriteSpec } from "../../../services/msads/msads-service.js";
import {
  McpError,
  JsonRpcErrorCode,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  markUpstreamRecords,
} from "@cesteral/shared";
import {
  addAnswerConfirmsWrite,
  attachMsAdsWriteFailureOutcome,
  guardBeforeWrite,
  outcomeOfConfirmedAnswer,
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

const TOOL_NAME = "msads_manage_ad_extensions";
const TOOL_TITLE = "Manage Microsoft Ads Ad Extensions";
const TOOL_DESCRIPTION = `Manage ad extensions in Microsoft Advertising — associate/disassociate extensions with campaigns or ad groups.

Operations:
- setAssociations: Link ad extensions to campaigns or ad groups
- deleteAssociations: Remove ad extension associations
- getAssociations: Query ad extension associations for campaigns or ad groups`;

export const ManageAdExtensionsInputSchema = z
  .object({
    operation: z
      .enum(["setAssociations", "deleteAssociations", "getAssociations"])
      .describe("Operation to perform"),
    data: z.record(z.string(), z.unknown()).describe("Operation data (varies by operation)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` without calling the Microsoft Ads API. No associations are changed."
      ),
  })
  .describe("Parameters for managing ad extensions");

export const ManageAdExtensionsOutputSchema = z
  .object({
    result: z.record(z.string(), z.any()).optional(),
    operation: z.string(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No associations were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `ad_extensions_managed` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` when Microsoft Ads' answer confirms every item, `refused` (with evidence: a check before any write request, or a 4xx throttle rejection in Microsoft's own error format) or `unknown` (a timeout, a lost reply, a 5xx, an item listed in PartialErrors, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run and on a read operation, which write nothing. `operationId` is the TrackingId when Microsoft gave one."
      ),
  })
  .describe("Ad extension management result");

type ManageAdExtensionsInput = z.infer<typeof ManageAdExtensionsInputSchema>;
type ManageAdExtensionsOutput = z.infer<typeof ManageAdExtensionsOutputSchema>;

/**
 * REST routes per the v13 docs' "Request Url" sections:
 * - SetAdExtensionsAssociations → POST /AdExtensionsAssociations/Set
 * - DeleteAdExtensionsAssociations → DELETE /AdExtensionsAssociations
 * - GetAdExtensionsAssociations → POST /AdExtensionsAssociations/Query
 * Set and Delete report rejected associations in `PartialErrors` (BatchError
 * index into `AdExtensionIdToEntityIdAssociations`) on an HTTP 200.
 */
const OPERATION_PATHS: Record<
  string,
  { path: string; method: "POST" | "PUT" | "DELETE"; batch?: MsAdsBatchWriteSpec }
> = {
  setAssociations: {
    path: "/AdExtensionsAssociations/Set",
    method: "POST",
    batch: {
      operation: "setAssociations",
      entityLabel: "ad extension associations",
      itemsField: "AdExtensionIdToEntityIdAssociations",
    },
  },
  deleteAssociations: {
    path: "/AdExtensionsAssociations",
    method: "DELETE",
    batch: {
      operation: "deleteAssociations",
      entityLabel: "ad extension associations",
      itemsField: "AdExtensionIdToEntityIdAssociations",
    },
  },
  getAssociations: { path: "/AdExtensionsAssociations/Query", method: "POST" },
};

export async function manageAdExtensionsLogic(
  input: ManageAdExtensionsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ManageAdExtensionsOutput> {
  guardBeforeWrite(input.dry_run, () =>
    assertMsAdsPayloadAccountScope(sdkContext, input.data, "data")
  );
  // Effect-class write: ad-extension associations are not a canonical entity.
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
            effectKind: "ad_extensions_managed",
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
  // answered (docs/write-outcome.md). A read operation writes nothing and
  // states no outcome. The try ends at the request.
  let dispatched = false;
  let since = 0;
  let result: Record<string, unknown>;
  let counts: Record<string, number | boolean> = {};
  let writeOutcome: WriteOutcome | undefined;
  try {
    const { msadsService } = resolveSessionServices(sdkContext);

    const op = OPERATION_PATHS[input.operation];
    if (!op) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Unknown ad extension operation: ${input.operation}`
      );
    }

    // Writes go through the PartialErrors mapping: a batch whose every item was
    // rejected throws; a partial success is reported in the effect summary.
    if (op.batch) {
      dispatched = true;
      since = markUpstreamRecords();
      const batch = await msadsService.executeOperation(
        op.path,
        input.data,
        context,
        op.method,
        op.batch
      );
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
      // Applied only when every item was accepted and the answer confirms the
      // write: an Add by the id minted for each item, any other batch by a JSON
      // object answer. An item in PartialErrors leaves the batch unknown.
      const confirmed =
        batch.failed === 0 &&
        (op.batch.idsField
          ? addAnswerConfirmsWrite(batch.response, {
              idsField: op.batch.idsField,
              requested: batch.requested,
            })
          : typeof batch.response === "object" &&
            batch.response !== null &&
            !Array.isArray(batch.response));
      writeOutcome = outcomeOfConfirmedAnswer(
        confirmed,
        batch.failed > 0
          ? `${batch.failed} of ${batch.requested} item(s) were listed in PartialErrors, so the batch is not shown to have applied`
          : "Microsoft Ads answered 2xx without confirming every item, so the write is not confirmed",
        since
      );
    } else {
      dispatched = true;
      since = markUpstreamRecords();
      result = (await msadsService.executeOperation(
        op.path,
        input.data,
        context,
        op.method
      )) as Record<string, unknown>;
    }
  } catch (error) {
    throw attachMsAdsWriteFailureOutcome(error, { dispatched, sinceRecord: since });
  }

  // Effect summary carries audit identity only — never the raw association data.
  const effect: EffectResult = {
    effectKind: "ad_extensions_managed",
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

export function manageAdExtensionsResponseFormatter(
  result: ManageAdExtensionsOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: ad extension ${result.operation} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No associations were changed.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Ad extension ${result.operation} completed\n\nResult:\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const manageAdExtensionsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ManageAdExtensionsInputSchema,
  outputSchema: ManageAdExtensionsOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "manage_ad_extensions",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.manage_ad_extensions.v1",
      // States what the write did on every answer of a real write (#422); a read operation states none.
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Associate sitelink extensions with a campaign",
      input: {
        operation: "setAssociations",
        data: {
          AccountId: 123456,
          AdExtensionIdToEntityIdAssociations: [{ AdExtensionId: 111, EntityId: 222 }],
          AssociationType: "Campaign",
        },
      },
    },
  ],
  logic: manageAdExtensionsLogic,
  responseFormatter: manageAdExtensionsResponseFormatter,
  // result is the raw association response (records and error text), printed in block 0. dryRun is symbolic and prints only the operation name.
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
