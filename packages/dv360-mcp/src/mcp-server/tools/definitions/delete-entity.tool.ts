// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getDeletableEntityTypesDynamic,
  requiresArchiveBeforeDelete,
} from "../utils/entity-mapping-dynamic.js";
import { extractEntityIds, EntityIdFieldsSchema } from "../utils/entity-id-extraction.js";
import { addIdValidationIssues } from "../utils/parent-id-validation.js";
import { runDv360DeleteDryRunDetailed, resolveDv360DeleteCapability } from "../utils/dry-run.js";
import {
  snapshotFromDv360Entity,
  buildDv360Snapshot,
  resolveDv360Currency,
} from "../utils/capture-snapshot.js";
import {
  elicitDeleteConfirmation,
  createLogger,
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  refusedBeforeDispatch,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";

const logger = createLogger("dv360-delete-entity");
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_delete_entity";

export const DeleteEntityInputSchema = z
  .object({
    entityType: z.enum(getDeletableEntityTypesDynamic() as [string, ...string[]]),
    ...EntityIdFieldsSchema,
    reason: z.string().optional(),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the deletion and returns a DryRunResult under `dryRun` (expected post-state = the entity with canonical status `deleted`) without calling the DV360 API. The entity is never deleted."
      ),
  })
  .superRefine((input, ctx) => {
    addIdValidationIssues(ctx, {
      entityType: input.entityType,
      input: input as Record<string, unknown>,
      operation: "delete",
      requireEntityId: true,
    });
  });

export const DeleteEntityOutputSchema = z.object({
  confirmed: z.boolean(),
  declineReason: z.string().optional(),
  success: z.boolean(),
  deletedEntity: z.record(z.string(), z.any()),
  timestamp: z.string().datetime(),
  dryRun: DryRunResultSchema.optional().describe(
    "Present only when the request was made with `dry_run: true`. The entity was NOT deleted."
  ),
  before: NormalizedEntitySnapshotSchema.optional().describe(
    "Pre-delete canonical snapshot, from the read performed before deletion. Populated for in-scope kinds (campaign, insertion_order, line_item)."
  ),
  after: NormalizedEntitySnapshotSchema.optional().describe(
    "Post-delete canonical snapshot — the pre-delete entity with canonical status `deleted` (DV360 hard-deletes; a re-read 404s). Undefined for out-of-scope kinds."
  ),
  dispatchedCapability: DispatchedCapabilitySchema.describe(
    "The concrete (operation, entityKind) this call resolved to. Present on every response — dry-run, decline, and real delete alike."
  ),
  writeOutcome: writeOutcomeSchema
    .optional()
    .describe(
      "What the write did: `applied`, `refused` (with evidence: a declined confirmation or other check before any DV360 request, or a DV360 4xx rejection in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the delete). Present on every answer of a real delete, error answers included; absent on a dry run, which writes nothing."
    ),
});

type DeleteEntityInput = z.infer<typeof DeleteEntityInputSchema>;
type DeleteEntityOutput = z.infer<typeof DeleteEntityOutputSchema>;

export async function deleteEntityLogic(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteEntityOutput> {
  // The write outcome (#422): a failure before the DELETE request is a refusal
  // with evidence, a failure of the request is classified by what DV360
  // answered (services/dv360/write-outcome.ts).
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runDeleteEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteEntity(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DeleteEntityOutput> {
  const entityIds = extractEntityIds(input, input.entityType);
  const primaryId =
    entityIds[`${input.entityType}Id`] ?? Object.values(entityIds).pop() ?? "(unknown)";

  const { dv360Service } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveDv360DeleteCapability(input.entityType);

  // Dry-run never mutates and never prompts for confirmation.
  if (input.dry_run === true) {
    const { result: dryRun, current } = await runDv360DeleteDryRunDetailed(
      { entityType: input.entityType, ids: entityIds },
      dv360Service,
      context
    );
    return {
      confirmed: true,
      success: dryRun.wouldSucceed,
      // The entity as it stands, which is what the delete would remove.
      deletedEntity: current ?? {},
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const confirmed = await elicitDeleteConfirmation({
    entityLabel: input.entityType,
    entityId: primaryId,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      success: false,
      deletedEntity: {},
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The deletion was declined at the confirmation prompt"),
    };
  }

  const entityBeforeDeletion = (await dv360Service.getEntity(
    input.entityType,
    entityIds,
    context
  )) as Record<string, any>;

  // DV360 refuses to delete a campaign / IO / line item / creative that is not
  // archived first. Fail before issuing the DELETE with an actionable error
  // instead of relaying the platform's 400.
  if (
    requiresArchiveBeforeDelete(input.entityType) &&
    entityBeforeDeletion?.entityStatus !== "ENTITY_STATUS_ARCHIVED"
  ) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `DV360 requires a ${input.entityType} to be archived before it can be deleted (current entityStatus: ${
        entityBeforeDeletion?.entityStatus ?? "unknown"
      }). Set entityStatus to ENTITY_STATUS_ARCHIVED first (dv360_bulk_update_status or dv360_update_entity), then retry.`,
      {
        entityType: input.entityType,
        entityId: primaryId,
        entityStatus: entityBeforeDeletion?.entityStatus ?? null,
      }
    );
  }

  // The advertiser's currency denominates both snapshots' amounts.
  const currency = await resolveDv360Currency(dv360Service, input.entityType, entityIds, context);
  const before: NormalizedEntitySnapshot | undefined = snapshotFromDv360Entity(
    input.entityType,
    entityIds,
    entityBeforeDeletion,
    currency
  );

  await dv360Service.deleteEntity(input.entityType, entityIds, context, () => {
    markDispatched();
  });

  // Record the operator-supplied audit reason (finding M1). This is a
  // snapshot-class write with no effect summary, so the reason is emitted to the
  // structured audit log rather than dropped silently.
  logger.info(
    { entityType: input.entityType, entityIds, reason: input.reason ?? null },
    "dv360 entity deleted"
  );

  // DV360 hard-deletes; a re-read 404s. The post-state is the pre-delete entity
  // with canonical status `deleted` (undefined for out-of-scope kinds).
  const after: NormalizedEntitySnapshot | undefined =
    buildDv360Snapshot(
      input.entityType,
      entityIds,
      entityBeforeDeletion,
      { ...entityBeforeDeletion, entityStatus: "ENTITY_STATUS_DELETED" },
      currency
    ) ?? undefined;

  return {
    confirmed: true,
    success: true,
    deletedEntity: entityBeforeDeletion,
    timestamp: new Date().toISOString(),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    dispatchedCapability,
    // The DELETE answered 2xx with a readable body (DV360 answers an empty
    // object, which the client also takes for a 204), the documented success.
    writeOutcome: writeOutcomeApplied(),
  };
}

export function deleteEntityResponseFormatter(result: DeleteEntityOutput): McpTextContent[] {
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Deletion cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: "Entity deleted: " + JSON.stringify(result.deletedEntity, null, 2),
    },
  ];
}

export const deleteEntityTool = {
  name: TOOL_NAME,
  title: "Delete Entity",
  description:
    "Permanently delete a DV360 entity. Supported types: advertiser, campaign, insertionOrder, lineItem, adGroup, creative, inventorySourceGroup " +
    "(DV360 has no delete method for customBiddingAlgorithm, inventorySource or locationList — archive those via dv360_update_entity instead). " +
    "Deleted entities cannot be recovered (subsequent get returns 404). " +
    "**Campaigns, insertion orders, line items and creatives must be in ENTITY_STATUS_ARCHIVED before delete** — DV360 rejects the delete otherwise, and this tool refuses before calling it. " +
    "Use dv360_bulk_update_status with status=ENTITY_STATUS_ARCHIVED first, then call this tool. " +
    "**Deleting an advertiser also deletes all of its child resources** (campaigns, insertion orders, line items, …) and cannot be undone. " +
    "adGroup delete is only supported for Demand Gen ad groups. " +
    "To stop an entity without deleting it, set entityStatus to ENTITY_STATUS_ARCHIVED (or PAUSED) with dv360_update_entity.",
  inputSchema: DeleteEntityInputSchema,
  outputSchema: DeleteEntityOutputSchema,
  inputExamples: [
    {
      label: "Delete a line item",
      input: {
        entityType: "lineItem",
        advertiserId: "1234567",
        lineItemId: "5678901",
        reason: "Removing unused line item from paused campaign",
      },
    },
    {
      label: "Delete a creative",
      input: {
        entityType: "creative",
        advertiserId: "1234567",
        creativeId: "8901234",
        reason: "Removing expired creative asset",
      },
    },
    {
      label: "Delete an insertion order",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567",
        insertionOrderId: "4445551",
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "delete_entity",
      operation: ["delete"],
      // Governed scope is the canonical kinds (campaign / insertion_order /
      // line_item). The tool deletes more DV360 types (creatives, ad groups,
      // advertisers, …) which resolve canonicalEntityKind:null — still
      // token-gated under enforce, just no canonical snapshot.
      entityKinds: ["campaign", "insertion_order", "line_item"],
      entityIdArgs: ["advertiserId", "campaignId", "insertionOrderId", "lineItemId"],
      readPartner: {
        toolName: "dv360_get_entity",
        // `dv360_get_entity` requires the `entityType` discriminator (its only
        // unconditionally-required arg) to know which resource to read — map it
        // so the read is self-describing, not convention-derived (Risk #6).
        argMap: {
          entityType: "entityType",
          advertiserId: "advertiserId",
          campaignId: "campaignId",
          insertionOrderId: "insertionOrderId",
          lineItemId: "lineItemId",
        },
      },
      schemaVersion: 1,
      contractId: "dv360.delete_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate (incl. the archived-before-delete
      // precondition for campaign / IO / line item / creative) +
      // symbolic apply (expected post-state = entity with status `deleted`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: deleteEntityLogic,
  responseFormatter: deleteEntityResponseFormatter,
  // The dry run reads the entity (displayName in expectedPostState).
  untrustedContent: {
    structuredPaths: [
      "$.deletedEntity",
      "$.dryRun",
      "$.before",
      "$.after",
      "$.writeOutcome.evidence",
    ],
    contentBlocks: [0],
  },
};
