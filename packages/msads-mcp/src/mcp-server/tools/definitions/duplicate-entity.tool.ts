// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { assertAccountScope } from "@cesteral/shared";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getDuplicateEntityTypeEnum,
  getEntityConfig,
  type MsAdsEntityType,
} from "../utils/entity-mapping.js";
import { runMsAdsDuplicateDryRun, resolveMsAdsDuplicateCapability } from "../utils/dry-run.js";
import { resolveMsAdsCurrency, snapshotFromMsAdsEntity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  markUpstreamRecords,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  addAnswerConfirmsWrite,
  attachMsAdsWriteFailureOutcome,
  guardBeforeWrite,
  outcomeOfConfirmedAnswer,
} from "../../../services/msads/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "msads_duplicate_entity";
const TOOL_TITLE = "Duplicate Microsoft Ads Entity";
const TOOL_DESCRIPTION = `Duplicate a Microsoft Advertising entity (copy it).

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Creates a copy of the entity (clone via read + create — MS Ads has no native copy operation).
The copy preserves the source's settings unless overridden via \`options\`, except
\`Status\`: the copy is always created \`Paused\` (a \`Status\` in \`options\` is ignored), so it
cannot spend until you activate it with msads_update_entity.
Only the entity itself is copied (one Add call): a campaign copy has none of the source's ad
groups, ads, keywords or criteria. Recreate those under the new campaign ID.
Use \`options\` (e.g. \`{ "Name": "Copy of …" }\`) to rename the copy.`;

/** Pull the first created ID out of an Add response (`*Ids: [...]`). */
function extractCreatedId(result: unknown): string {
  const record = (result ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key.endsWith("Ids") && Array.isArray(value)) {
      const first = value.find((v) => v != null);
      if (first != null) return String(first);
    }
  }
  return "";
}

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    accountId: z.string().min(1).describe("Microsoft Ads Account ID that owns the entity"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe("Optional copy overrides (e.g., a new Name)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy — the source with any `options` applied and `Status` forced to `Paused`) without calling the Microsoft Ads API. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a Microsoft Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    result: z
      .record(z.string(), z.any())
      .describe("Add-operation response with the new entity ID(s)"),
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
        "What the write did: `applied` when Microsoft Ads' answer confirms it, `refused` (with evidence: a check before any write request, or a 4xx throttle rejection in Microsoft's own error format) or `unknown` (a timeout, a lost reply, a 5xx, an item listed in PartialErrors, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is the TrackingId when Microsoft gave one."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

/** `options` changes the copy, never which campaign or account is copied. */
function targetConflicts(input: DuplicateEntityInput) {
  return payloadTargetConflicts(
    input.options,
    [
      { argument: "entityId", value: input.entityId, fields: ["Id"] },
      { argument: "accountId", value: input.accountId, fields: ["AccountId"] },
    ],
    "options"
  );
}

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  const { msadsService, dispatchedCapability } = guardBeforeWrite(input.dry_run, () => {
    // The body names an account; the session header pins one. They must match.
    assertAccountScope(
      input.accountId,
      resolveSessionServices(sdkContext).boundAccountId,
      "accountId"
    );
    return {
      msadsService: resolveSessionServices(sdkContext).msadsService,
      dispatchedCapability: resolveMsAdsDuplicateCapability(input.entityType),
    };
  });

  if (input.dry_run === true) {
    const dryRun = await runMsAdsDuplicateDryRun(
      {
        entityType: input.entityType,
        accountId: input.accountId,
        entityId: input.entityId,
        options: input.options,
      },
      msadsService,
      context
    );
    return {
      result: {},
      sourceEntityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  guardBeforeWrite(input.dry_run, () => assertNoTargetConflicts(targetConflicts(input)));

  // The write outcome (#422, #444): the source is read first, so a failure of
  // that read (marked by the service) is a refusal, since no Add left. The try
  // ends at the write.
  let since = 0;
  let duplicated: Awaited<ReturnType<typeof msadsService.duplicateEntity>>;
  try {
    since = markUpstreamRecords();
    duplicated = await msadsService.duplicateEntity(
      input.entityType as MsAdsEntityType,
      input.accountId,
      input.entityId,
      input.options,
      context
    );
  } catch (error) {
    throw attachMsAdsWriteFailureOutcome(error, { dispatched: true, sinceRecord: since });
  }
  const { result, item } = duplicated;
  const idsField = getEntityConfig(input.entityType as MsAdsEntityType).idsField;
  const writeOutcome = outcomeOfConfirmedAnswer(
    addAnswerConfirmsWrite(result, { idsField, requested: 1 }),
    "Microsoft Ads answered 2xx without an id for the copy, so the write is not confirmed",
    since
  );

  // MS Ads Add returns only IDs, so the `after` snapshot is normalized from the
  // submitted copy with the new ID. Duplicate has no `before`.
  const createdId = extractCreatedId(result);
  const after: NormalizedEntitySnapshot | undefined = snapshotFromMsAdsEntity(
    input.entityType,
    createdId,
    item,
    await resolveMsAdsCurrency(msadsService, context),
    msadsService.getAccountId?.()
  );

  return {
    result: result as Record<string, unknown>,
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
      text: `${result.entityType} ${result.sourceEntityId} duplicated successfully\nResult:\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "msads",
      contractPlatformSlug: "msads",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` supports duplication on MS Ads (account-scoped,
      // self-contained Add payload); the input enum already restricts to it.
      entityKinds: ["campaign"],
      entityIdArgs: ["accountId", "entityId"],
      readPartner: {
        toolName: "msads_get_entity",
        argMap: { entityType: "entityType", accountId: "accountId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "msads.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic: read the source and project it as the copy (empty
      // new ID). `after` is normalized from the submitted copy. No `before`.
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
        accountId: "123456789",
        entityId: "987654321",
      },
    },
    {
      label: "Duplicate a campaign with a new name",
      input: {
        entityType: "campaign",
        accountId: "123456789",
        entityId: "987654321",
        options: { Name: "Copy of Summer Campaign" },
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // dryRun declared: runMsAdsDuplicateDryRun reads the source entity, so expectedPostState carries its Name. result is the raw Add response, printed in block 0.
  untrustedContent: {
    structuredPaths: ["$.result", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
