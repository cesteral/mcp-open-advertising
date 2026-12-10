// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  ALL_TARGETING_TYPES,
  type TargetingParentType,
  type TargetingType,
  TARGETING_TYPE_DESCRIPTIONS,
  getSupportedTargetingParentTypes,
  refineTargetingInput,
  addTargetingTypeForParentIssue,
  buildTargetingIds,
} from "../utils/targeting-metadata.js";
import { getTargetingRequiredIdInputShape } from "../utils/targeting-input-shape.js";
import {
  elicitDeleteConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { createLogger } from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const logger = createLogger("dv360-delete-assigned-targeting");

const TOOL_NAME = "dv360_delete_assigned_targeting";
const TOOL_TITLE = "Delete DV360 Assigned Targeting Option";

const TOOL_DESCRIPTION = `Delete an assigned targeting option from a DV360 entity.

**Warning:** This action is irreversible. The targeting option will be immediately removed from the entity.

Use \`dv360_list_assigned_targeting\` first to find the assignedTargetingOptionId to delete.`;

/**
 * Input schema for delete assigned targeting tool
 */
const TargetingRequiredIdInputShape = getTargetingRequiredIdInputShape();

export const DeleteAssignedTargetingInputSchema = z
  .object({
    parentType: z
      .enum(getSupportedTargetingParentTypes() as [string, ...string[]])
      .describe("Type of parent entity"),
    advertiserId: z.string().describe("DV360 Advertiser ID"),
    ...TargetingRequiredIdInputShape,
    targetingType: z
      .enum(ALL_TARGETING_TYPES as unknown as [string, ...string[]])
      .describe("Targeting type"),
    assignedTargetingOptionId: z.string().describe("The assigned targeting option ID to delete"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` (expected effect = the targeting option would be deleted) without prompting for confirmation or calling the DV360 API. Nothing is deleted."
      ),
  })
  .superRefine(refineTargetingInput)
  .superRefine((input, ctx) => addTargetingTypeForParentIssue("delete", input, ctx))
  .describe("Parameters for deleting an assigned targeting option");

/**
 * Output schema for delete assigned targeting tool
 */
export const DeleteAssignedTargetingOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    success: z.boolean().describe("Whether deletion was successful"),
    deletedTargetingOptionId: z.string().describe("ID of the deleted targeting option"),
    parentType: z.string().describe("Parent entity type"),
    targetingType: z.string().describe("Targeting type"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was deleted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `assigned_targeting_deleted` + scalar audit summary). Present on a confirmed delete."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (DV360 answered the DELETE with a readable 2xx), `refused` (with evidence: a declined confirmation or other check before any DV360 request, or a DV360 4xx rejection in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, an unreadable 2xx, a re-sent DELETE that ended in a 4xx). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Delete result");

type DeleteAssignedTargetingInput = z.infer<typeof DeleteAssignedTargetingInputSchema>;
type DeleteAssignedTargetingOutput = z.infer<typeof DeleteAssignedTargetingOutputSchema>;

/**
 * Delete assigned targeting tool logic
 */
export async function deleteAssignedTargetingLogic(
  input: DeleteAssignedTargetingInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteAssignedTargetingOutput> {
  // The write outcome (#422): a failure before the DELETE request is a refusal
  // with evidence, a failure of the request is classified by what DV360
  // answered (services/dv360/write-outcome.ts); a dry run states none.
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runDeleteAssignedTargeting(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteAssignedTargeting(
  input: DeleteAssignedTargetingInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DeleteAssignedTargetingOutput> {
  // Effect-class write: no canonical entity snapshot for a targeting option.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    const expectedEffect: EffectResult = {
      effectKind: "assigned_targeting_deleted",
      summary: {
        parent_type: input.parentType,
        targeting_type: input.targetingType,
        deleted_targeting_option_id: input.assignedTargetingOptionId,
      },
    };

    // P4: the dry-run used to hard-code wouldSucceed:true, so it reported
    // "would succeed" for a targeting option that will 404 at execute. Do a
    // read-only existence check via the same coordinates the delete uses: a
    // confirmed-missing option flips wouldSucceed to false with a NOT_FOUND
    // error; a transient read failure stays conservative (wouldSucceed:true,
    // don't block a real delete on a flaky preview). validationSource stays
    // "symbolic" — the only non-"none" value the effect dry-run schema allows,
    // and it never claims native/upstream validation succeeded.
    const validationErrors: DryRunValidationError[] = [];
    let wouldSucceed = true;
    try {
      const { targetingService } = resolveSessionServices(sdkContext);
      const ids = buildTargetingIds(
        input.parentType as TargetingParentType,
        input.advertiserId,
        input
      );
      await targetingService.getAssignedTargetingOption(
        input.parentType as TargetingParentType,
        ids,
        input.targetingType as TargetingType,
        input.assignedTargetingOptionId,
        context
      );
    } catch (err: any) {
      const status = err?.data?.httpStatus ?? err?.statusCode;
      const message: string = err?.message ?? String(err);
      const isNotFound = status === 404 || /not\s*found/i.test(message);
      if (isNotFound) {
        wouldSucceed = false;
        validationErrors.push({
          code: "TARGETING_OPTION_NOT_FOUND",
          message:
            `assignedTargetingOptionId "${input.assignedTargetingOptionId}" was not found on ` +
            `the ${input.parentType} for ${input.targetingType} — the delete would 404`,
          field: "assignedTargetingOptionId",
        });
      } else {
        // Transient / non-404: do not block the delete on a preview read that
        // could not confirm existence either way. Log for observability.
        logger.warn(
          {
            toolName: TOOL_NAME,
            assignedTargetingOptionId: input.assignedTargetingOptionId,
            error: message,
          },
          "delete-assigned-targeting dry-run existence check failed transiently; not blocking"
        );
      }
    }

    return {
      confirmed: true,
      // The projection, consistent with `dryRun.wouldSucceed`: nothing was deleted.
      success: wouldSucceed,
      deletedTargetingOptionId: input.assignedTargetingOptionId,
      parentType: input.parentType,
      targetingType: input.targetingType,
      timestamp: new Date().toISOString(),
      dryRun: assertGovernedEffectDryRun(
        {
          wouldSucceed,
          validationErrors,
          validationSource: "symbolic",
          expectedEffectSource: "symbolic",
          expectedEffect,
        },
        TOOL_NAME,
        { requiresValidation: true, requiresSimulation: true }
      ),
      dispatchedCapability,
    };
  }

  const confirmed = await elicitDeleteConfirmation({
    entityLabel: `${input.targetingType} targeting on ${input.parentType}`,
    entityId: input.assignedTargetingOptionId,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      success: false,
      deletedTargetingOptionId: input.assignedTargetingOptionId,
      parentType: input.parentType,
      targetingType: input.targetingType,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The deletion was declined at the confirmation prompt"),
    };
  }

  const { targetingService } = resolveSessionServices(sdkContext);

  // Build IDs object using config-driven helper
  const ids = buildTargetingIds(input.parentType as TargetingParentType, input.advertiserId, input);

  await targetingService.deleteAssignedTargetingOption(
    input.parentType as TargetingParentType,
    ids,
    input.targetingType as TargetingType,
    input.assignedTargetingOptionId,
    context,
    () => {
      markDispatched();
    }
  );

  const effect: EffectResult = {
    effectKind: "assigned_targeting_deleted",
    summary: {
      parent_type: input.parentType,
      targeting_type: input.targetingType,
      deleted_targeting_option_id: input.assignedTargetingOptionId,
    },
  };

  return {
    confirmed: true,
    success: true,
    deletedTargetingOptionId: input.assignedTargetingOptionId,
    parentType: input.parentType,
    targetingType: input.targetingType,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    // The DELETE answered 2xx with a readable body (DV360 answers an empty
    // object, which the client also takes for a 204), the documented success.
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Format response for MCP client
 */
export function deleteAssignedTargetingResponseFormatter(
  result: DeleteAssignedTargetingOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: deleting ${result.targetingType} targeting option ${result.deletedTargetingOptionId} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was deleted.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Deletion of targeting option ${result.deletedTargetingOptionId} cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const typeDesc =
    TARGETING_TYPE_DESCRIPTIONS[result.targetingType as TargetingType] || result.targetingType;

  return [
    {
      type: "text" as const,
      text: `Successfully deleted ${result.targetingType} targeting option

Deleted ID: ${result.deletedTargetingOptionId}
Parent: ${result.parentType}
Type: ${typeDesc}

Timestamp: ${result.timestamp}`,
    },
  ];
}

/**
 * Delete Assigned Targeting Tool Definition
 */
export const deleteAssignedTargetingTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DeleteAssignedTargetingInputSchema,
  outputSchema: DeleteAssignedTargetingOutputSchema,
  inputExamples: [
    {
      label: "Delete geo targeting from a line item",
      input: {
        parentType: "lineItem",
        advertiserId: "1234567",
        lineItemId: "5678901",
        targetingType: "TARGETING_TYPE_GEO_REGION",
        assignedTargetingOptionId: "lineItems-5678901-geoRegion-123456",
      },
    },
    {
      label: "Delete channel exclusion from an advertiser",
      input: {
        parentType: "advertiser",
        advertiserId: "1234567",
        targetingType: "TARGETING_TYPE_CHANNEL",
        assignedTargetingOptionId: "advertisers-1234567-channel-789012",
      },
    },
    {
      label: "Delete keyword targeting from an ad group",
      input: {
        parentType: "adGroup",
        advertiserId: "1234567",
        adGroupId: "3334441",
        targetingType: "TARGETING_TYPE_KEYWORD",
        assignedTargetingOptionId: "adGroups-3334441-keyword-654321",
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true, // Deleting the same ID twice is idempotent (second call fails gracefully)
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "delete_assigned_targeting",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["advertiserId", "assignedTargetingOptionId"],
      schemaVersion: 1,
      contractId: "dv360.delete_assigned_targeting.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: deleteAssignedTargetingLogic,
  responseFormatter: deleteAssignedTargetingResponseFormatter,
  // Output carries only ids and caller input echoed back; the dry run existence check reports a fixed message, not the platform's.
  untrustedContent: { structuredPaths: ["$.writeOutcome.evidence"], contentBlocks: [] },
};
