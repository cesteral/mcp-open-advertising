// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { withPinterestWriteOutcome } from "../../../services/pinterest/write-outcome.js";
import { getDuplicateEntityTypeEnum, type PinterestEntityType } from "../utils/entity-mapping.js";
import {
  runPinterestDuplicateDryRun,
  resolvePinterestDuplicateCapability,
} from "../utils/dry-run.js";
import {
  resolvePinterestCurrency,
  snapshotFromPinterestEntity,
} from "../utils/capture-snapshot.js";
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
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { pinterestPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "pinterest_duplicate_entity";
const TOOL_TITLE = "Duplicate Pinterest Ads Entity";
const TOOL_DESCRIPTION = `Duplicate a Pinterest Ads entity (copy it).

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Creates a copy of the entity (clone via read + create — Pinterest has no native copy API).
The copy keeps the source's settings unless overridden via \`options\`, except
\`status\`: the copy is always created \`PAUSED\` (a \`status\` in \`options\` is ignored), so it
cannot spend until you activate it with \`pinterest_update_entity\` or \`pinterest_bulk_update_status\`.
Only the campaign itself is copied, not its ad groups or ads.
Use \`options\` (Pinterest field names, e.g. \`{ "name": "Copy of …" }\`) to rename or adjust the copy.`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    adAccountId: z.string().min(1).describe("Pinterest ad account ID"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Optional Pinterest fields to set on the copy (e.g. name). A status here is ignored: the copy is always PAUSED."
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy — the source with any `options` applied and `status` forced to `PAUSED`) without calling the Pinterest API. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a Pinterest Ads entity");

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
      "Post-duplicate canonical snapshot of the created copy (in-scope kind: campaign — the only Pinterest kind that supports duplication). Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the duplicate did (read the source, create the copy): `applied` when Pinterest's answer carried the created copy and its id, `refused` (with evidence) when a check or the source read failed before the create request, otherwise `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

function targetConflicts(input: DuplicateEntityInput) {
  return pinterestPayloadConflicts(input, input.options, "options");
}

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  if (input.dry_run === true) return runDuplicateEntity(input, context, sdkContext, () => 0);
  return withPinterestWriteOutcome((markDispatched) =>
    runDuplicateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDuplicateEntity(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DuplicateEntityOutput> {
  const { pinterestService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");
  const dispatchedCapability = resolvePinterestDuplicateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runPinterestDuplicateDryRun(
      {
        entityType: input.entityType,
        adAccountId: input.adAccountId,
        entityId: input.entityId,
        options: input.options,
      },
      pinterestService,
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

  const newEntity = (await pinterestService.duplicateEntity(
    input.entityType as PinterestEntityType,
    { adAccountId: input.adAccountId },
    input.entityId,
    input.options,
    context,
    { onSend: markDispatched }
  )) as Record<string, unknown>;

  // The duplicate returns the full new entity, so normalize it directly for the
  // canonical `after` snapshot (no re-read needed). Duplicate has no `before`.
  // Best-effort: undefined for out-of-scope kinds.
  const newId = String(newEntity?.id ?? "");
  const after: NormalizedEntitySnapshot | undefined = snapshotFromPinterestEntity(
    input.entityType,
    newId,
    newEntity,
    await resolvePinterestCurrency(
      pinterestService,
      input.entityType,
      newEntity,
      input.adAccountId,
      context
    )
  );

  return {
    newEntity,
    sourceEntityId: input.entityId,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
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
      platform: "pinterest",
      contractPlatformSlug: "pinterest",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` supports duplication on Pinterest (PinterestService
      // rejects adGroup/ad); the tool's input enum already restricts to it.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "pinterest_get_entity",
        argMap: { entityType: "entityType", adAccountId: "adAccountId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "pinterest.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422, #444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic: read the source and project the PAUSED copy that
      // buildPinterestDuplicateCopy would create (empty new ID). `after` is
      // normalized from the returned new entity.
      // No `before`.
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
        adAccountId: "1234567890",
        entityId: "1800123456789",
      },
    },
    {
      label: "Duplicate a campaign with a new name",
      input: {
        entityType: "campaign",
        adAccountId: "1234567890",
        entityId: "1800123456789",
        options: {
          name: "Copy of Summer Campaign",
        },
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // The dry run reads the source entity, so its expected post-state carries platform text.
  untrustedContent: {
    structuredPaths: ["$.newEntity", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
