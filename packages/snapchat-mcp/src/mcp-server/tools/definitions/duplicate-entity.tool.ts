// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getDuplicateEntityTypeEnum, type SnapchatEntityType } from "../utils/entity-mapping.js";
import {
  runSnapchatDuplicateDryRun,
  resolveSnapchatDuplicateCapability,
} from "../utils/dry-run.js";
import { resolveSnapchatCurrency, snapshotFromSnapchatEntity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  confirmedWriteRequestId,
  withSnapchatWriteOutcome,
} from "../../../services/snapchat/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { snapchatPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "snapchat_duplicate_entity";
const TOOL_TITLE = "Duplicate Snapchat Ads Entity";
const TOOL_DESCRIPTION = `Duplicate a Snapchat Ads entity (copy it).

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Creates a copy of the entity (clone via read + create — Snapchat has no native copy API).
The copy preserves the source's settings, overridden by any fields in \`options\`.

\`status\`: the copy is always created \`PAUSED\` (a \`status\` in \`options\` is ignored), so it
cannot spend until you activate it with \`snapchat_update_entity\` or \`snapchat_bulk_update_status\`.
Use \`options\` (e.g. \`{ "name": "Copy of …" }\`) to rename the copy.`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    adAccountId: z.string().min(1).describe("Snapchat Advertiser ID"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Optional copy overrides (e.g., new name). A status here is ignored: the copy is always PAUSED."
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy — the source with any `options` applied and `status` forced to `PAUSED`) without calling the Snapchat API. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a Snapchat Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    newEntity: z.record(z.string(), z.any()).describe("Newly created duplicate entity data"),
    sourceEntityId: z.string(),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No copy was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-duplicate canonical snapshot of the created copy (in-scope kind: campaign). Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (Snapchat confirmed the sub-request: SUCCESS with the entity), `refused` (with evidence: a check before any Snapchat write request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is Snapchat's `request_id` when it sent one."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

function targetConflicts(input: DuplicateEntityInput) {
  return snapchatPayloadConflicts(input, input.options, "options");
}

/**
 * The write outcome (#422, #444): the source read and every check before the
 * create request are refusals with evidence when they fail, a failure of the
 * create is `unknown` (no 4xx is a definitive rejection, see
 * docs/write-outcome.md), and a confirmed create is `applied`.
 */
export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  return withSnapchatWriteOutcome((markDispatched) =>
    runDuplicateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDuplicateEntity(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DuplicateEntityOutput> {
  const { snapchatService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");
  const dispatchedCapability = resolveSnapchatDuplicateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runSnapchatDuplicateDryRun(
      { entityType: input.entityType, entityId: input.entityId, options: input.options },
      snapchatService,
      context
    );
    return {
      newEntity: {},
      sourceEntityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflicts(input));

  const newEntity = (await snapchatService.duplicateEntity(
    input.entityType as SnapchatEntityType,
    { adAccountId: input.adAccountId },
    input.entityId,
    input.options,
    context,
    { onSend: markDispatched }
  )) as Record<string, unknown>;
  // The service throws on a sub-request Snapchat did not confirm, so an entity
  // here is a confirmed create.
  const writeOutcome = writeOutcomeApplied(confirmedWriteRequestId(newEntity));

  // The duplicate returns the full new entity, so normalize it directly for the
  // canonical `after` snapshot (no re-read needed). Duplicate has no `before`.
  const newId = String(newEntity?.id ?? "");
  const after: NormalizedEntitySnapshot | undefined = snapshotFromSnapchatEntity(
    input.entityType,
    newId,
    newEntity,
    await resolveSnapchatCurrency(snapchatService, input.entityType, newEntity, context)
  );

  return {
    newEntity,
    sourceEntityId: input.entityId,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome,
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
  return [
    {
      type: "text" as const,
      text: `${result.entityType} ${result.sourceEntityId} duplicated successfully\nNew entity:\n${JSON.stringify(result.newEntity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "snapchat",
      contractPlatformSlug: "snapchat",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` supports duplication on Snapchat (its create endpoint
      // needs no extra parent ID); the input enum already restricts to it.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "snapchat_get_entity",
        argMap: { entityType: "entityType", adAccountId: "adAccountId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "snapchat.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic: read the source and project it as the copy (empty
      // new ID). `after` is normalized from the returned new entity. No `before`.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Duplicate a campaign",
      input: {
        entityType: "campaign",
        adAccountId: "8adc3db7-8148-4fbf-999c-8a2e1c5b8f0a",
        entityId: "92e1c5b8-8148-4fbf-999c-8adc3db78148",
      },
    },
    {
      label: "Duplicate a campaign with a new name",
      input: {
        entityType: "campaign",
        adAccountId: "8adc3db7-8148-4fbf-999c-8a2e1c5b8f0a",
        entityId: "92e1c5b8-8148-4fbf-999c-8adc3db78148",
        options: { name: "Copy of Summer Campaign" },
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.newEntity", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
