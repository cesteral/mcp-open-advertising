// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { Cm360ProfileIdSchema, cm360EntityIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getDeletableEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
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
import { cm360WriteOutcomeOptions } from "../../../services/cm360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "cm360_delete_entity";
const TOOL_TITLE = "Delete CM360 Entity";
const TOOL_DESCRIPTION = `Delete a Campaign Manager 360 entity.

**Supported entity types:** ${getDeletableEntityTypeEnum().join(", ")}

Only floodlightActivity supports deletion. Other entity types must be archived by updating their status.`;

const EFFECT_KIND = "entity_deleted";

export const DeleteEntityInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getDeletableEntityTypeEnum()).describe("Type of entity to delete"),
    entityId: cm360EntityIdSchema("The entity ID to delete"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the deletion and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be deletion) without prompting for confirmation or calling the CM360 API. The entity is never deleted."
      ),
  })
  .describe("Parameters for deleting a CM360 entity");

export const DeleteEntityOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    deleted: z.boolean().describe("Whether the entity was deleted"),
    entityType: z.string(),
    entityId: z.string().describe("ID of the deleted entity"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The entity was NOT deleted."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `entity_deleted` + scalar audit summary). Present on a confirmed delete. CM360's only deletable type (floodlightActivity) is not a canonical ad entity, so this write carries no before/after snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; floodlightActivity is not a canonical entity kind). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (CM360 answered the DELETE 2xx with an empty body or `{}`, its documented success), `refused` (a check before any CM360 request, such as a declined confirmation, or a 4xx whose CM360 error reason the vendor documents as a failed request, see docs/write-outcome.md) or `unknown` (a timeout, a lost reply, any other 4xx, a 5xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity deletion result");

type DeleteEntityInput = z.infer<typeof DeleteEntityInputSchema>;
type DeleteEntityOutput = z.infer<typeof DeleteEntityOutputSchema>;

export async function deleteEntityLogic(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DeleteEntityOutput> {
  // The write outcome (#422): a failure before the DELETE request (validation,
  // a declined or unanswerable confirmation) is a refusal with evidence; a
  // failure of the request is `unknown` (no grounded definitive-rejection set,
  // see services/cm360/write-outcome.ts); a dry run states none.
  if (input.dry_run === true) return runDeleteEntity(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
    runDeleteEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDeleteEntity(
  input: DeleteEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<DeleteEntityOutput> {
  // Effect-class write: CM360's only deletable type (floodlightActivity) is not
  // in the canonical ENTITY_KIND_MAP, so a delete can never produce a before/after
  // snapshot. The capability is `manage` with a null entity kind.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    const dryRun = buildEffectDryRun(input);
    return {
      confirmed: true,
      deleted: false,
      entityType: input.entityType,
      entityId: input.entityId,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const confirmed = await elicitDeleteConfirmation({
    entityLabel: input.entityType,
    entityId: input.entityId,
    sdkContext,
  });
  if (!confirmed) {
    return {
      confirmed: false,
      declineReason: "user_declined",
      deleted: false,
      entityType: input.entityType,
      entityId: input.entityId,
      timestamp: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: refusedBeforeDispatch("The deletion was declined at the confirmation prompt"),
    };
  }

  const { cm360Service } = resolveSessionServices(sdkContext);

  await cm360Service.deleteEntity(
    input.entityType as CM360EntityType,
    input.profileId,
    input.entityId,
    context,
    () => {
      markDispatched();
    }
  );

  const effect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType, entity_id: input.entityId },
  };

  return {
    confirmed: true,
    deleted: true,
    entityType: input.entityType,
    entityId: input.entityId,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    // CM360 answers a DELETE 204 (the client reads it as `{}`); a 2xx whose body
    // was not readable JSON threw before this line and is `unknown`.
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Symbolic effect dry-run for `delete_entity`. CM360 has no native validate-only
 * delete, so both axes are symbolic. Validates the entity id is non-empty (guards
 * whitespace-only ids Zod's `.min(1)` admits) and projects the scalar would-be
 * effect. Pure (no I/O).
 */
function buildEffectDryRun(input: DeleteEntityInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  if (input.entityId.trim().length === 0) {
    validationErrors.push({
      code: "INVALID_ENTITY_ID",
      message: "entityId must be a non-empty entity id",
      field: "entityId",
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: { entity_kind: input.entityType, entity_id: input.entityId },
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

export function deleteEntityResponseFormatter(result: DeleteEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: deleting ${result.entityType} ${result.entityId} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). The entity was NOT deleted.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Deletion of ${result.entityId} cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Entity ${result.entityId} deleted successfully\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const deleteEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DeleteEntityInputSchema,
  outputSchema: DeleteEntityOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "delete_entity",
      // CM360's only deletable type (floodlightActivity) is not a canonical ad
      // entity, so this delete has no snapshot — governed as a generic `manage`
      // effect rather than an entity-class `delete`.
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "cm360.delete_entity.v1",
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
      label: "Delete a floodlight activity",
      input: {
        profileId: "123456",
        entityType: "floodlightActivity",
        entityId: "345678",
      },
    },
  ],
  logic: deleteEntityLogic,
  responseFormatter: deleteEntityResponseFormatter,
  // The delete dry run is symbolic (no read) and the delete response is discarded; text names only the caller's entity type and ID.
  // A refusal's evidence can carry the platform's own error text.
  untrustedContent: { structuredPaths: ["$.writeOutcome.evidence"], contentBlocks: [] },
};
