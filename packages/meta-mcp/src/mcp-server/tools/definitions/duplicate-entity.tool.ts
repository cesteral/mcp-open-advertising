// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getDuplicateEntityTypeEnum } from "../utils/entity-mapping.js";
import { runMetaDuplicateDryRun, resolveMetaDuplicateCapability } from "../utils/dry-run.js";
import { captureMetaSnapshot } from "../utils/capture-snapshot.js";
import {
  attachMetaWarnings,
  formatMetaWarnings,
  metaWarningsOf,
  type MetaWarning,
} from "../utils/targeting-warnings.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
  recordedUpstreamTraceId,
  sanitizeOperationId,
} from "@cesteral/shared";
import { metaWriteOutcomeOptions } from "../../../services/meta/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "meta_duplicate_entity";
const TOOL_TITLE = "Duplicate Meta Ads Entity";
const TOOL_DESCRIPTION = `Duplicate a campaign, ad set, or ad via POST /{id}/copies.

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Returns the new entity ID. Use meta_get_entity to fetch the full entity.

**Options:**
- \`rename_options\`: { prefix, suffix } for naming the copy
- \`status_option\`: ACTIVE, PAUSED, or INHERITED_FROM_SOURCE

**Note:** Effective 2026-05-19 Meta blocks \`/copies\` for Advantage+ Shopping and Advantage+ App campaigns (Marketing API v25.0). Use the standard Advantage+ campaign structure for those objectives instead.`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    renameOptions: z
      .object({
        prefix: z.string().optional(),
        suffix: z.string().optional(),
      })
      .optional()
      .describe("Naming options for the copy"),
    statusOption: z
      .enum(["ACTIVE", "PAUSED", "INHERITED_FROM_SOURCE"])
      .optional()
      .describe("Status for the copy (default: PAUSED)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy, projected from the source) without calling the Meta API. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a Meta Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    result: z.record(z.string(), z.any()).describe("Duplication result (includes new entity ID)"),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No copy was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-duplicate canonical snapshot, re-read from the created copy by its new ID (in-scope kinds: campaign, ad_set, ad). Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied`, `refused` (with evidence: a check before any Graph request, or a Graph 4xx rejection) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the copy). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

/** Best-effort: pull the new copy's ID out of a Meta `/copies` response. */
function extractCopiedId(result: Record<string, unknown>): string | undefined {
  if (typeof result?.id === "string") return result.id;
  for (const [key, value] of Object.entries(result ?? {})) {
    if (/^copied_.*_id$/.test(key) && typeof value === "string") return value;
  }
  const adIds = (result as { ad_object_ids?: unknown[] })?.ad_object_ids;
  if (Array.isArray(adIds) && adIds.length > 0 && adIds[0] != null) return String(adIds[0]);
  return undefined;
}

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  const { metaService } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveMetaDuplicateCapability(input.entityType);

  if (input.dry_run === true) {
    // targeting warnings (#229) for a copied ad set's targeting: response
    // text only. An execute has no targeting in its input and adds no read.
    const targetingWarnings: MetaWarning[] = [];
    const dryRun = await runMetaDuplicateDryRun(
      {
        entityType: input.entityType,
        entityId: input.entityId,
        statusOption: input.statusOption,
        renameOptions: input.renameOptions,
      },
      metaService,
      context,
      targetingWarnings
    );
    return attachMetaWarnings(
      {
        result: {},
        entityType: input.entityType,
        timestamp: new Date().toISOString(),
        dryRun,
        dispatchedCapability,
      },
      targetingWarnings
    );
  }

  const options: Record<string, unknown> = {};

  if (input.renameOptions) {
    const renameOptions: Record<string, string> = {};
    if (input.renameOptions.prefix) {
      renameOptions.rename_prefix = input.renameOptions.prefix;
    }
    if (input.renameOptions.suffix) {
      renameOptions.rename_suffix = input.renameOptions.suffix;
    }
    if (Object.keys(renameOptions).length > 0) {
      options.rename_options = renameOptions;
    }
  }

  if (input.statusOption) {
    options.status_option = input.statusOption;
  }

  // The write outcome (#422): a failure of the /copies request is classified by
  // what Graph answered (metaWriteOutcomeOptions); anything that cannot show the
  // copy did not happen is unknown.
  let operationId: string | undefined;
  const result = await withWriteFailureOutcome(metaWriteOutcomeOptions, async (markDispatched) => {
    const since = markDispatched();
    const copied = (await metaService.duplicateEntity(
      input.entityId,
      Object.keys(options).length > 0 ? options : undefined,
      context
    )) as Record<string, unknown>;
    operationId = sanitizeOperationId(recordedUpstreamTraceId("x-fb-trace-id", since));
    return copied;
  });

  // Re-read the created copy by its new ID for the canonical `after` snapshot
  // (Meta's /copies returns only IDs). Duplicate has no `before`. Best-effort:
  // undefined for out-of-scope kinds, unextractable IDs, or read failure.
  const copiedId = extractCopiedId(result);
  const after: NormalizedEntitySnapshot | undefined = copiedId
    ? await captureMetaSnapshot(metaService, input.entityType, copiedId, context)
    : undefined;

  // Graph answered 2xx. Only an answer that names the copy confirms it.
  const writeOutcome = copiedId
    ? writeOutcomeApplied(operationId)
    : writeOutcomeUnknown(
        "Graph answered 2xx without the copy's id, so the duplicate is not confirmed",
        operationId
      );

  return {
    result,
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
          formatMetaWarnings(metaWarningsOf(result)) +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Entity duplicated successfully\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
      platform: "meta_ads",
      contractPlatformSlug: "meta",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      entityKinds: ["campaign", "ad_set", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "meta_get_entity",
        argMap: { entityType: "entityType", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "meta.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic apply: read the source and
      // project it as the copy (landing status + empty new ID). `after` is
      // re-read from the created copy by its new ID. Duplicate has no `before`.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Duplicate a campaign with prefix",
      input: {
        entityType: "campaign",
        entityId: "23456789012345",
        renameOptions: { prefix: "Copy of " },
        statusOption: "PAUSED",
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // The dry run reads the source entity, so its expected post-state carries platform text.
  untrustedContent: {
    structuredPaths: ["$.result", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
