// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { runDv360DuplicateDryRun, resolveDv360DuplicateCapability } from "../utils/dry-run.js";
import { snapshotFromDv360Entity, resolveDv360Currency } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_duplicate_entity";
const TOOL_TITLE = "Duplicate DV360 Entity";

/**
 * Entity types that can be duplicated. Line items use DV360's native
 * `lineItems:duplicate`; insertion orders (no native method in v4) are copied
 * GET → POST create.
 */
const DUPLICATABLE_ENTITY_TYPES = ["insertionOrder", "lineItem"] as const;
type DuplicatableEntityType = (typeof DUPLICATABLE_ENTITY_TYPES)[number];

const TOOL_DESCRIPTION = `Duplicate a DV360 insertion order or line item.

**Supported entity types:** ${DUPLICATABLE_ENTITY_TYPES.join(", ")}

- **lineItem**: uses DV360's native \`lineItems:duplicate\` method — a server-side copy of the
  line item. The copy is never left running: if DV360 returns it ACTIVE it is set to PAUSED.
  Check its assigned targeting with dv360_list_assigned_targeting before activating it.
- **insertionOrder**: DV360 has no native duplicate for insertion orders, so the tool reads the
  source, strips server-assigned fields and creates a new insertion order with the same
  configuration in **ENTITY_STATUS_DRAFT** (the only status DV360 accepts on create). Line items
  under the source IO are not copied.

**Options:**
- \`displayName\`: Custom name for the copy (defaults to "Copy of {original name}")

Returns the new entity. Use dv360_get_entity to verify.`;

// Flat object (not a discriminated union) so MCP clients see every parameter:
// a top-level union is emitted to the wire as an empty object schema. The
// source ID stays in the platform's own field name (`insertionOrderId` /
// `lineItemId`), matching `dv360_get_entity`'s arg shape so the governed
// `readPartner` mapping is satisfiable; `superRefine` requires the one that
// matches `entityType`.
export const DuplicateEntityInputSchema = z
  .object({
    entityType: z
      .enum(DUPLICATABLE_ENTITY_TYPES)
      .describe("Type of entity to duplicate: insertionOrder or lineItem"),
    advertiserId: z.string().describe("DV360 Advertiser ID that owns the entity"),
    insertionOrderId: z
      .string()
      .min(1)
      .optional()
      .describe("ID of the insertion order to duplicate (required when entityType=insertionOrder)"),
    lineItemId: z
      .string()
      .min(1)
      .optional()
      .describe("ID of the line item to duplicate (required when entityType=lineItem)"),
    displayName: z
      .string()
      .optional()
      .describe("Optional display name for the copy (defaults to 'Copy of {original}')"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy in ENTITY_STATUS_DRAFT, projected from the source) without calling the DV360 API. No copy is created."
      ),
  })
  .superRefine((input, ctx) => {
    const idField = `${input.entityType}Id` as "insertionOrderId" | "lineItemId";
    if (!input[idField]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [idField],
        message: `${idField} is required when entityType is ${input.entityType}`,
      });
    }
  })
  .describe("Parameters for duplicating a DV360 entity");

export const DuplicateEntityOutputSchema = z
  .object({
    duplicatedEntity: z.record(z.string(), z.any()).describe("The newly created entity"),
    sourceEntityId: z.string().describe("ID of the source entity"),
    entityType: z.string().describe("Type of entity duplicated"),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No copy was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-duplicate canonical snapshot of the created copy (in-scope kinds: insertion_order, line_item). Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied`, `refused` (with evidence: a check or source read that failed before the request that creates the copy, or a DV360 4xx rejection of it in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the copy, or any failure after the create request left, such as the read-back or the pause of the copy). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  // The write outcome (#422): a failure before the request that creates the copy
  // is a refusal with evidence; once it left, a failure is classified by what
  // DV360 answered, and a failure of a later step (the read-back, the pause of
  // an ACTIVE copy) is unknown because the copy exists.
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runDuplicateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDuplicateEntity(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DuplicateEntityOutput> {
  const { dv360Service } = resolveSessionServices(sdkContext);

  const entityType = input.entityType as DuplicatableEntityType;
  const entityIdField = `${entityType}Id`;
  const entityId = (
    input.entityType === "insertionOrder" ? input.insertionOrderId : input.lineItemId
  ) as string;

  const ids: Record<string, string> = {
    advertiserId: input.advertiserId,
    [entityIdField]: entityId,
  };

  const dispatchedCapability = resolveDv360DuplicateCapability(entityType);

  if (input.dry_run === true) {
    const dryRun = await runDv360DuplicateDryRun(
      { entityType, ids, displayName: input.displayName },
      dv360Service,
      context
    );
    return {
      duplicatedEntity: {},
      sourceEntityId: entityId,
      entityType,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const newEntity = (await dv360Service.duplicateEntity(
    entityType,
    ids,
    input.displayName,
    context,
    () => {
      markDispatched();
    }
  )) as Record<string, unknown>;

  // The duplicate returns the created copy. Fold its new ID into the ids so the
  // `after` snapshot's `platformEntityId` reflects the copy, not the source.
  // Duplicate has no `before`. Best-effort: undefined for out-of-scope kinds.
  const newId = newEntity?.[entityIdField];
  const idsForAfter =
    typeof newId === "string" || typeof newId === "number"
      ? { advertiserId: input.advertiserId, [entityIdField]: String(newId) }
      : ids;
  const currency = await resolveDv360Currency(dv360Service, entityType, ids, context);
  const after: NormalizedEntitySnapshot | undefined = snapshotFromDv360Entity(
    entityType,
    idsForAfter,
    newEntity ?? {},
    currency
  );

  return {
    duplicatedEntity: newEntity,
    sourceEntityId: entityId,
    entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    // The create answered 2xx and the copy was read back (line item: with the
    // `duplicateLineItemId` the answer must carry), the documented success.
    writeOutcome: writeOutcomeApplied(),
  };
}

export function duplicateEntityResponseFormatter(result: DuplicateEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: duplicating ${result.entityType} ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). No copy was created.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const entity = result.duplicatedEntity;
  const newId = entity[`${result.entityType}Id`] ?? entity.name ?? "unknown";

  return [
    {
      type: "text" as const,
      text: [
        `DV360 ${result.entityType} duplicated successfully`,
        "",
        `Source Entity ID: ${result.sourceEntityId}`,
        `New Entity ID: ${newId}`,
        `Display Name: ${entity.displayName ?? "N/A"}`,
        `Timestamp: ${result.timestamp}`,
        "",
        JSON.stringify(entity, null, 2),
      ].join("\n"),
    },
  ];
}

export const duplicateEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DuplicateEntityInputSchema,
  outputSchema: DuplicateEntityOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only insertionOrder / lineItem are duplicatable; both are governed
      // kinds with a canonical snapshot.
      entityKinds: ["insertion_order", "line_item"],
      // The source ID is carried in the platform's own field name so the read
      // partner (dv360_get_entity, which requires insertionOrderId/lineItemId)
      // can be satisfied from the manifest.
      entityIdArgs: ["advertiserId", "insertionOrderId", "lineItemId"],
      readPartner: {
        toolName: "dv360_get_entity",
        // `dv360_get_entity` requires the `entityType` discriminator (its only
        // unconditionally-required arg) to know which resource to read — map it
        // so the read is self-describing, not convention-derived (Risk #6).
        argMap: {
          entityType: "entityType",
          advertiserId: "advertiserId",
          insertionOrderId: "insertionOrderId",
          lineItemId: "lineItemId",
        },
      },
      schemaVersion: 1,
      contractId: "dv360.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic: read the source and project it as the non-running
      // DRAFT copy (empty new ID).
      // `after` re-reads the created copy by its new ID. No `before`.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Duplicate a line item",
      input: {
        entityType: "lineItem",
        advertiserId: "1234567890",
        lineItemId: "9876543210",
        displayName: "Q2 Display LI - Copy",
      },
    },
    {
      label: "Duplicate an insertion order",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567890",
        insertionOrderId: "5555555555",
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // The dry run reads the source entity, so its expected post-state carries platform text.
  untrustedContent: {
    structuredPaths: ["$.duplicatedEntity", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
