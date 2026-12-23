// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { getEntityTypeEnum } from "../utils/entity-mapping.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { resolveTiktokDuplicateCapability, runTiktokDuplicateDryRun } from "../utils/dry-run.js";
import { resolveTiktokCurrency, snapshotFromTiktokEntity } from "../utils/capture-snapshot.js";
import { TIKTOK_DUPLICATE_UNSUPPORTED_MESSAGE } from "../../../services/tiktok/tiktok-service.js";
import { mcpConfig } from "../../../config/index.js"; // poll config only
import {
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  attachWriteFailureOutcome,
  markUpstreamRecords,
  sanitizeOperationId,
  writeOutcomeOf,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { tiktokWriteOutcomeOptions } from "../../../services/tiktok/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "tiktok_duplicate_entity";
const TOOL_TITLE = "Duplicate TikTok Ads Campaign";
const TOOL_DESCRIPTION = `Duplicate a TikTok Ads campaign, through TikTok's asynchronous campaign copy task.

**Campaigns only.** TikTok has no copy endpoint for any other entity, so \`adGroup\` and \`ad\` are refused
without a request (read the source with \`tiktok_get_entity\` and create a new one with \`tiktok_create_entity\`).

The copy takes the campaign's children along (default copy mode). The tool creates the copy task
(\`/campaign/copy/task/create/\`) and waits for it (\`/campaign/copy/task/check/\`, about 3 minutes at most).
The copy is always created \`DISABLE\`d (a status in \`options\` is ignored), and it is read back and disabled if
TikTok did not honour that, so it cannot deliver until you enable it with \`tiktok_bulk_update_status\`.
Use \`options\` for \`campaign_name\` (default \`COPIED_{source name}\`), \`budget\`, and one shared schedule for
the copied children (\`schedule_type\`, \`schedule_start_time\`, \`schedule_end_time\`, UTC).

Limits: allowlisted apps only; REACH, TRAFFIC, VIDEO_VIEWS, ENGAGEMENT, APP_PROMOTION, LEAD_GENERATION and
WEB_CONVERSIONS campaigns of at most 20 children, not Smart+ or Upgraded Smart+ campaigns. From 2027-01-01
TikTok fails the copy of non-Search Legacy Manual Flow Sales, App Promotion and Lead Generation campaigns (its
error is returned as is); use the Smart+ create tools for those. If the wait runs out the copy may still
complete: look for it before copying again.`;

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z
      .enum(getEntityTypeEnum())
      .describe("Type of entity to duplicate. Only `campaign` can be duplicated."),
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Optional campaign copy settings: campaign_name, budget, and one shared ad group schedule (schedule_type, schedule_start_time, schedule_end_time; UTC `YYYY-MM-DD HH:MM:SS`). Anything else is refused. A status here is ignored: the copy is always DISABLE."
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy, projected from the source campaign and always disabled) without creating a copy task. The source campaign is read."
      ),
  })
  .describe("Parameters for duplicating a TikTok Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    newEntity: z
      .record(z.string(), z.any())
      .describe("The new campaign as read back after the copy task finished (includes its ID)"),
    copy: z
      .object({
        taskId: z.string(),
        taskStatus: z.string(),
        totalAdCount: z.number().nullable(),
        successAdCount: z.number().nullable(),
        warnings: z
          .array(z.string())
          .describe(
            "Ad group level problems TikTok reported (a failed ad group, ads not copied). The campaign exists regardless."
          ),
      })
      .optional()
      .describe("What TikTok's copy task reported. Absent on a dry run."),
    sourceEntityId: z.string(),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No copy was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-duplicate canonical snapshot of the created copy (in-scope kind: campaign, the only kind TikTok can copy). Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the copy did: `applied` (TikTok's copy task finished `SUCCESS` and named the new campaign; `operationId` is the task id), `refused` (with evidence: a check before any TikTok request, or a real 4xx answer in TikTok's own envelope with a throttle or access-token code to the create request) or `unknown` (a timeout, a lost reply, a 5xx, an HTTP 200 envelope error, and every failure after TikTok accepted the task: a check that errors, a task that fails or does not finish within the poll limit). Present on every answer of a real copy, error answers included; absent on a dry run, which copies nothing."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

/** Ids in the payload that name another target than the call does. */
function targetConflicts(input: DuplicateEntityInput) {
  return payloadTargetConflicts(
    input.options,
    [
      { argument: "entityId", value: input.entityId, fields: ["campaign_id"] },
      { argument: "advertiserId", value: input.advertiserId, fields: ["advertiser_id"] },
    ],
    "options"
  );
}

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  // TikTok has no copy endpoint for ad groups or ads. Both the dry run and the
  // execute path refuse: a dry run that reported "would succeed" for a call
  // that can only fail would mislead governance.
  const refuseUnsupportedType = (): void => {
    if (input.entityType !== "campaign") {
      throw new McpError(JsonRpcErrorCode.InvalidRequest, TIKTOK_DUPLICATE_UNSUPPORTED_MESSAGE);
    }
  };
  if (input.dry_run === true) refuseUnsupportedType();
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveTiktokDuplicateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runTiktokDuplicateDryRun(
      { entityType: input.entityType, entityId: input.entityId, options: input.options },
      tiktokService,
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

  // The write outcome (#422): a failure before the create request is a refusal
  // with evidence; a failure of that request is classified by what TikTok
  // answered (tiktokWriteOutcomeOptions). Once TikTok has accepted the copy task,
  // every failure is `unknown` (the service says so on the error it throws): the
  // copy may exist whatever the failing request answered.
  let dispatched = false;
  let writeStart = 0;
  try {
    assertNoTargetConflicts(targetConflicts(input));

    refuseUnsupportedType();

    // Only on the real-execution path, so a dry-run preview with a different id is allowed.
    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

    dispatched = true;
    writeStart = markUpstreamRecords();
    const { campaign, copy } = await tiktokService.duplicateEntity(
      "campaign",
      input.entityId,
      input.options,
      context,
      {
        intervalMs: mcpConfig.tiktokCopyTaskPollIntervalMs,
        maxAttempts: mcpConfig.tiktokCopyTaskMaxPollAttempts,
      }
    );
    // The task finished `SUCCESS` and named the new campaign (the service throws
    // otherwise): the copy exists. The task id names it.
    const writeOutcome = writeOutcomeApplied(sanitizeOperationId(copy.taskId));

    // The copy task reports the new campaign's id; `campaign` is its read-back.
    // Duplicate has no `before`. Best-effort: undefined when the read-back failed
    // (the entity then carries only the id).
    const newId = String(campaign.campaign_id ?? "");
    const after: NormalizedEntitySnapshot | undefined = snapshotFromTiktokEntity(
      input.entityType,
      newId,
      campaign,
      await resolveTiktokCurrency(tiktokService, input.entityType, campaign, context),
      tiktokService.advertiserId
    );

    return {
      newEntity: campaign,
      copy,
      sourceEntityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      ...(after ? { after } : {}),
      dispatchedCapability,
      writeOutcome,
    };
  } catch (error) {
    // An outcome the service already attached (the task was accepted) stands.
    if (writeOutcomeOf(error) !== undefined) throw error;
    throw attachWriteFailureOutcome(error, {
      dispatched,
      upstream: tiktokWriteOutcomeOptions(writeStart),
    });
  }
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
      text:
        `${result.entityType} ${result.sourceEntityId} duplicated successfully (the copy is disabled)\nNew entity:\n${JSON.stringify(result.newEntity, null, 2)}` +
        (result.copy && result.copy.warnings.length > 0
          ? `\n\nTikTok reported problems copying ad groups or ads:\n${result.copy.warnings.map((w) => `  - ${w}`).join("\n")}`
          : "") +
        `\n\nTimestamp: ${result.timestamp}`,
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
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` can be copied (TikTok has no ad group / ad copy endpoint);
      // the tool refuses the other kinds.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "tiktok_get_entity",
        argMap: { entityType: "entityType", advertiserId: "advertiserId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "tiktok.duplicate_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic: read the source campaign and project it as the
      // disabled copy (empty new ID). `after` is normalized from the copy read
      // back after the task finished. No `before`.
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
        advertiserId: "1234567890",
        entityId: "1800123456789",
      },
    },
    {
      label: "Duplicate a campaign with a new name and one shared ad group schedule",
      input: {
        entityType: "campaign",
        advertiserId: "1234567890",
        entityId: "1800123456789",
        options: {
          campaign_name: "Copy of Summer Campaign",
          schedule_type: "SCHEDULE_FROM_NOW",
          schedule_start_time: "2027-03-01 00:00:00",
        },
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // The new campaign, its copy-task report (TikTok's error text, ad group names) and the dry run's
  // projection of the source all carry platform text.
  untrustedContent: {
    structuredPaths: ["$.newEntity", "$.copy", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
