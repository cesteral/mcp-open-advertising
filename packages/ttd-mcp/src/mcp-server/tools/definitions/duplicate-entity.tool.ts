// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getDuplicateEntityTypeEnum, type TtdEntityType } from "../utils/entity-mapping.js";
import { runTtdDuplicateDryRun, resolveTtdDuplicateCapability } from "../utils/dry-run.js";
import { snapshotFromTtdEntity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  outcomeOfEntityAnswer,
  ttdWriteOutcomeOptions,
} from "../../../services/ttd/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { entityTargetConflicts } from "../utils/parent-id-validation.js";

const TOOL_NAME = "ttd_duplicate_entity";
const TOOL_TITLE = "Duplicate TTD Entity";
const TOOL_DESCRIPTION = `Duplicate a The Trade Desk entity (copy it).

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Creates a copy by reading the source and creating a new campaign from its core settings: advertiser, name, description, version, seed, budget, start/end dates, time zone, pacing mode, primary channel, goals and conversion-reporting columns. The rest of the source payload is not copied — TTD rejects deprecated properties echoed from a GET response (410 Gone). Use \`options\` (e.g. \`{ "CampaignName": "Copy of …" }\`) to rename the copy or set anything else; \`options\` win over copied values.

**The copy is not live:** only the campaign is created. Ad groups, flights, and the source's status are not copied, so the copy cannot bid until you add ad groups.

For a full-fidelity copy that includes ad groups, TTD's native asynchronous clone is \`POST /v3/campaign/clone\` or the \`campaignClonesCreate\` GraphQL mutation (available via \`ttd_graphql_query\`).`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe("Optional copy overrides (e.g., a new CampaignName)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy — the copied core settings with any `options` applied) without calling the TTD API. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a TTD entity");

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
        "What the duplicate did: `applied` (TTD answered 2xx for the copy's create with the new campaign's id), `refused` (with evidence: a check before any TTD write; reading the source is not a write; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429 on the create, a 2xx without the new campaign's id). Present on every answer of a real duplicate, error answers included; absent on a dry run, which creates nothing."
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
  const { ttdService } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveTtdDuplicateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runTtdDuplicateDryRun(
      { entityType: input.entityType, entityId: input.entityId, options: input.options },
      ttdService,
      context
    );
    return {
      newEntity: {},
      sourceEntityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, entityTargetConflicts(input, input.options, "options")),
      dispatchedCapability,
    };
  }

  // The write outcome (#422): reading the source is not a write, so a failure
  // there is a refusal with evidence; a failure of the create is classified by what
  // TTD answered (`docs/write-outcome.md`).
  const newEntity = (await withWriteFailureOutcome(
    ttdWriteOutcomeOptions,
    async (markDispatched) => {
      assertNoTargetConflicts(entityTargetConflicts(input, input.options, "options"));
      return ttdService.duplicateEntity(
        input.entityType as TtdEntityType,
        input.entityId,
        input.options,
        context,
        markDispatched
      );
    }
  )) as unknown as Record<string, any>;
  const writeOutcome = outcomeOfEntityAnswer(newEntity, "CampaignId");

  // The duplicate returns the full new entity, so normalize it directly for the
  // canonical `after` snapshot (no re-read needed). Duplicate has no `before`.
  const newId = String(newEntity?.CampaignId ?? newEntity?.Id ?? "");
  const after: NormalizedEntitySnapshot | undefined = snapshotFromTtdEntity(
    input.entityType,
    newId,
    newEntity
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
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` supports duplication on TTD (its create body is
      // self-contained); the input enum already restricts to it.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "ttd_get_entity",
        argMap: { entityType: "entityType", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "ttd.duplicate_entity.v1",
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
        entityId: "cmp-9876543",
      },
    },
    {
      label: "Duplicate a campaign with a new name",
      input: {
        entityType: "campaign",
        entityId: "cmp-9876543",
        options: { CampaignName: "Copy of Summer Campaign" },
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
