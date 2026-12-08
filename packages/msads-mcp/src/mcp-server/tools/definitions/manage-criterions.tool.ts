// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { MsAdsBatchWriteSpec } from "../../../services/msads/msads-service.js";
import {
  McpError,
  JsonRpcErrorCode,
  assertGovernedEffectDryRun,
  elicitBulkDeleteConfirmation,
  irreversibleNotConfirmedError,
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

const TOOL_NAME = "msads_manage_criterions";
const TOOL_TITLE = "Manage Microsoft Ads Targeting Criterions";
const TOOL_DESCRIPTION = `Manage targeting criterions for Microsoft Advertising campaigns and ad groups.

Operations:
- add: Add targeting criterions (location, age, gender, device, etc.)
- update: Update existing criterions (e.g., bid adjustments)
- delete: Remove criterions
- getByCampaign: Get criterions for a campaign
- getByAdGroup: Get criterions for an ad group`;

export const ManageCriterionsInputSchema = z
  .object({
    operation: z
      .enum(["add", "update", "delete", "getByCampaign", "getByAdGroup"])
      .describe("Operation to perform"),
    entityLevel: z
      .enum(["campaign", "adGroup"])
      .describe("Whether targeting is at campaign or ad group level"),
    data: z.record(z.string(), z.unknown()).describe("Operation data (varies by operation)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` without calling the Microsoft Ads API. No criterions are changed."
      ),
  })
  .describe("Parameters for managing targeting criterions");

export const ManageCriterionsOutputSchema = z
  .object({
    result: z.record(z.string(), z.any()).optional(),
    operation: z.string(),
    entityLevel: z.string(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No criterions were changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `criterions_managed` + scalar audit summary incl. operation + entity level). Present on a confirmed execute."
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
  .describe("Criterion management result");

type ManageCriterionsInput = z.infer<typeof ManageCriterionsInputSchema>;
type ManageCriterionsOutput = z.infer<typeof ManageCriterionsOutputSchema>;

/**
 * Add / Update / Delete report rejected items on an HTTP 200: Add and Update
 * via `NestedPartialErrors` (plus an id list on Add — `CampaignCriterionIds` /
 * `AdGroupCriterionIds`), Delete via `PartialErrors` indexing into the
 * submitted id list (`add|update|delete{campaign,adgroup}criterions.md`
 * Response Body Elements).
 */
function getOperation(
  operation: string,
  entityLevel: string
): { path: string; method: "POST" | "PUT" | "DELETE"; batch?: MsAdsBatchWriteSpec } {
  const level = entityLevel === "campaign" ? "Campaign" : "AdGroup";
  const entityLabel = `${entityLevel === "campaign" ? "campaign" : "ad group"} criterions`;
  const ops: Record<
    string,
    { path: string; method: "POST" | "PUT" | "DELETE"; batch?: MsAdsBatchWriteSpec }
  > = {
    add: {
      path: `/${level}Criterions`,
      method: "POST",
      batch: {
        operation: "add",
        entityLabel,
        itemsField: `${level}Criterions`,
        idsField: `${level}CriterionIds`,
      },
    },
    update: {
      path: `/${level}Criterions`,
      method: "PUT",
      batch: { operation: "update", entityLabel, itemsField: `${level}Criterions` },
    },
    delete: {
      path: `/${level}Criterions`,
      method: "DELETE",
      batch: { operation: "delete", entityLabel, itemsField: `${level}CriterionIds` },
    },
    getByCampaign: { path: "/CampaignCriterions/QueryByIds", method: "POST" },
    getByAdGroup: { path: "/AdGroupCriterions/QueryByIds", method: "POST" },
  };
  const op = ops[operation];
  if (!op) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, `Unknown criterion operation: ${operation}`);
  }
  return op;
}

export async function manageCriterionsLogic(
  input: ManageCriterionsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ManageCriterionsOutput> {
  // Effect-class write: targeting criterions are not a canonical entity.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      operation: input.operation,
      entityLevel: input.entityLevel,
      timestamp: new Date().toISOString(),
      dryRun: assertGovernedEffectDryRun(
        {
          wouldSucceed: true,
          validationErrors: [],
          validationSource: "symbolic",
          expectedEffectSource: "symbolic",
          expectedEffect: {
            effectKind: "criterions_managed",
            summary: { operation: input.operation, entity_level: input.entityLevel },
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

    const op = getOperation(input.operation, input.entityLevel);

    // A deleted criterion cannot be restored (re-adding one makes a new criterion
    // with a new id): confirm the delete as irreversible before it is sent. Add,
    // update and the reads do not prompt. A refusal here is a refusal before any request.
    if (input.operation === "delete") {
      const idsField = op.batch?.itemsField ?? "";
      const ids = Array.isArray(input.data[idsField]) ? (input.data[idsField] as unknown[]) : [];
      const confirmed = await elicitBulkDeleteConfirmation({
        count: ids.length,
        entityLabel: `${input.entityLevel} criterion`,
        impactPreview: ids.map(String),
        sdkContext,
      });
      if (!confirmed) {
        throw irreversibleNotConfirmedError(`the ${input.entityLevel} criterion delete`);
      }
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

  // Effect summary carries audit identity only — never the raw criterion data.
  const effect: EffectResult = {
    effectKind: "criterions_managed",
    summary: { operation: input.operation, entity_level: input.entityLevel, ...counts },
  };

  return {
    result,
    operation: input.operation,
    entityLevel: input.entityLevel,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    ...(writeOutcome ? { writeOutcome } : {}),
  };
}

export function manageCriterionsResponseFormatter(
  result: ManageCriterionsOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: ${result.entityLevel} criterion ${result.operation} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No criterions were changed.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `${result.entityLevel} criterion ${result.operation} completed\n\nResult:\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const manageCriterionsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ManageCriterionsInputSchema,
  outputSchema: ManageCriterionsOutputSchema,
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
      contractToolSlug: "manage_criterions",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "msads.manage_criterions.v1",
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
      label: "Get campaign targeting criterions",
      input: {
        operation: "getByCampaign",
        entityLevel: "campaign",
        data: { CampaignId: 123456, CriterionType: "Location" },
      },
    },
  ],
  logic: manageCriterionsLogic,
  responseFormatter: manageCriterionsResponseFormatter,
  // result is the raw criterion response (records and error text), printed in block 0. dryRun is symbolic and prints only operation/level.
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
