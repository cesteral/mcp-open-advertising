// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type LinkedInEntityType } from "../utils/entity-mapping.js";
import { adAccountUrnSchema, refineAdAccountUrn } from "../utils/ad-account-param.js";
import { assertDuplicable } from "../../../services/linkedin/linkedin-service.js";
import {
  runLinkedInDuplicateDryRun,
  resolveLinkedInDuplicateCapability,
} from "../utils/dry-run.js";
import { snapshotFromLinkedInEntity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

import {
  linkedinWriteOutcomeOptions,
  outcomeOfCreateAnswer,
} from "../../../services/linkedin/write-outcome.js";
const TOOL_NAME = "linkedin_duplicate_entity";
const TOOL_TITLE = "Duplicate LinkedIn Ads Entity";
/**
 * An ad account cannot be copied (`assertDuplicable`).
 */
const DUPLICABLE_ENTITY_TYPES = getEntityTypeEnum().filter((t) => t !== "adAccount") as [
  string,
  ...string[],
];

const TOOL_DESCRIPTION = `Copy a LinkedIn Ads entity by reading it and creating a new entity with the same settings.

**Supported entity types:** ${DUPLICABLE_ENTITY_TYPES.join(", ")}

LinkedIn does not have a native copy API endpoint, so this tool:
1. Reads the source entity
2. Strips read-only fields (id, changeAuditStamps, etc.)
3. Sets name to "Copy of {name}" (or custom name if provided)
4. Sets status to DRAFT
5. Creates the new entity

**Gotchas:**
- Pass the source's ad account as \`adAccountUrn\`; the copy is created in that account.
- An adAccount cannot be duplicated (create one instead).
- A creative's copy keeps its campaign and content and starts with \`intendedStatus: DRAFT\`.
- The new entity will be in DRAFT status regardless of source status.
- Some entity-specific fields may need manual adjustment after duplication.
- References to other entities (e.g., a campaign's campaignGroup) are preserved from source.`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(DUPLICABLE_ENTITY_TYPES).describe("Type of entity to duplicate"),
    entityUrn: z.string().min(1).describe("The source entity URN to copy"),
    adAccountUrn: adAccountUrnSchema,
    newName: z
      .string()
      .optional()
      .describe("Name for the new entity (defaults to 'Copy of {original name}')"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy in DRAFT, projected from the source) without creating anything."
      ),
  })
  .superRefine(refineAdAccountUrn)
  .describe("Parameters for duplicating a LinkedIn Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    sourceUrn: z.string(),
    newEntity: z.record(z.string(), z.any()).describe("The newly created entity"),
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
        "What the write did: `applied`, `refused` (with evidence: a check before any LinkedIn request, or a 429 QUOTA_EXCEEDED answer) or `unknown` (a timeout, a lost reply, a 5xx, any other 4xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

/**
 * The write outcome (#422, #444): a failure or decline before the LinkedIn
 * requests is a refusal with evidence; a failure of a request is classified by
 * what LinkedIn answered (`linkedinWriteOutcomeOptions`); a dry run states none.
 */
export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  if (input.dry_run === true) return runDuplicateEntity(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
    runDuplicateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runDuplicateEntity(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DuplicateEntityOutput> {
  const { linkedInService } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveLinkedInDuplicateCapability(input.entityType);
  // Refused on dry-run too: a dry-run must not approve a copy the write refuses.
  assertDuplicable(input.entityType as LinkedInEntityType);

  if (input.dry_run === true) {
    const dryRun = await runLinkedInDuplicateDryRun(
      {
        entityType: input.entityType,
        entityUrn: input.entityUrn,
        adAccountUrn: input.adAccountUrn,
        newName: input.newName,
      },
      linkedInService,
      context
    );
    return {
      sourceUrn: input.entityUrn,
      newEntity: {},
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const newEntity = (await linkedInService.duplicateEntity(
    input.entityType as LinkedInEntityType,
    input.entityUrn,
    input.adAccountUrn,
    { newName: input.newName },
    context,
    // The copy is read first (a GET), so a failure of that read is a refusal:
    // the create below is the first request that writes.
    { beforeWrite: () => void markDispatched() }
  )) as unknown as Record<string, unknown>;

  // The duplicate returns the full new entity, so normalize it directly for the
  // canonical `after` snapshot (no re-read needed). Duplicate has no `before`.
  // Best-effort: undefined for out-of-scope kinds.
  const newUrn = newEntity?.id != null ? String(newEntity.id) : "";
  const after: NormalizedEntitySnapshot | undefined = snapshotFromLinkedInEntity(
    input.entityType,
    newUrn,
    newEntity
  );

  return {
    sourceUrn: input.entityUrn,
    newEntity,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome: outcomeOfCreateAnswer(newEntity, "the copy"),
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
      text: `${result.entityType} duplicated from ${result.sourceUrn}\n\nNew entity:\n${JSON.stringify(result.newEntity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Governed scope is campaign. campaignGroup / creative duplicate but
      // resolve canonicalEntityKind:null — still token-gated.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityUrn"],
      readPartner: {
        toolName: "linkedin_get_entity",
        argMap: {
          entityType: "entityType",
          entityUrn: "entityUrn",
          adAccountUrn: "adAccountUrn",
        },
      },
      schemaVersion: 1,
      contractId: "linkedin_ads.duplicate_entity.v1",
      // `dry_run` = symbolic: read the source and project it as the DRAFT copy
      // (empty new URN). `after` is normalized from the returned new entity
      // (the LinkedIn duplicate re-creates and returns it). No `before`.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Duplicate a campaign with default name",
      input: {
        entityType: "campaign",
        entityUrn: "urn:li:sponsoredCampaign:123456789",
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
      },
    },
    {
      label: "Duplicate a campaign group with custom name",
      input: {
        entityType: "campaignGroup",
        entityUrn: "urn:li:sponsoredCampaignGroup:987654321",
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
        newName: "Q2 2026 Brand Awareness (Copy)",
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
