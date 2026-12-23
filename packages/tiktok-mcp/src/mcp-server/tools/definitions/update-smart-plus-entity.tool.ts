// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAccountScope,
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  attachWriteFailureOutcome,
  markUpstreamRecords,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import {
  getSmartPlusEntityConfig,
  getSmartPlusEntityTypeEnum,
  type SmartPlusEntityType,
} from "../utils/smart-plus-mapping.js";
import {
  outcomeOfSuccessData,
  tiktokWriteOutcomeOptions,
} from "../../../services/tiktok/write-outcome.js";
import {
  runSmartPlusUpdateDryRun,
  resolveSmartPlusUpdateCapability,
  smartPlusUpdateErrors,
} from "../utils/smart-plus-dry-run.js";
import {
  captureSmartPlusEntity,
  smartPlusSnapshotFromEntity,
} from "../utils/smart-plus-snapshot.js";
import { resolveTiktokCurrency } from "../utils/capture-snapshot.js";

const TOOL_NAME = "tiktok_update_smart_plus_entity";
const TOOL_TITLE = "Update TikTok Upgraded Smart+ Entity";
const TOOL_DESCRIPTION = `Update a TikTok Upgraded Smart+ campaign, ad group or ad (\`/smart_plus/{campaign,adgroup,ad}/update/\`).

**Supported entity types:** ${getSmartPlusEntityTypeEnum().join(", ")}

The legacy \`tiktok_update_entity\` cannot edit Upgraded Smart+ entities (TikTok's \`{campaign,adgroup,ad}/update/\` refuse them), so use this tool. The entity ID goes in the body as \`campaign_id\`, \`adgroup_id\` or \`smart_plus_ad_id\`, set from \`entityId\`; put the fields to change in \`data\`.

**Gotchas:**
- Status changes (pause, resume, delete) are not update fields: use \`tiktok_update_smart_plus_status\`.
- Several fields cannot be changed once set (for example a campaign's \`budget_mode\`, \`sales_destination\` and \`is_search_campaign\`).
- advertiser_id is automatically injected`;

export const UpdateSmartPlusEntityInputSchema = z
  .object({
    entityType: z.enum(getSmartPlusEntityTypeEnum()).describe("Type of entity to update"),
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    entityId: z
      .string()
      .min(1)
      .describe("The campaign_id, adgroup_id or smart_plus_ad_id to update"),
    data: z.record(z.string(), z.any()).describe("Fields to update as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the TikTok update. The entity is never modified."
      ),
  })
  .describe("Parameters for updating a TikTok Upgraded Smart+ entity");

export const UpdateSmartPlusEntityOutputSchema = z
  .object({
    entityId: z.string(),
    entityType: z.string(),
    updated: z.boolean(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The mutation was NOT applied."
    ),
    before: NormalizedEntitySnapshotSchema.optional().describe(
      "Pre-write canonical snapshot, captured at the start of the handler. Undefined when the pre-read fails."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-write canonical snapshot, normalized from the entity the update returns (re-read fallback). Undefined when both fail."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (TikTok answered `code: 0` with a data object), `refused` (with evidence: a check before any TikTok request, or a real 4xx answer in TikTok's own envelope with a throttle or access-token code) or `unknown` (a timeout, a lost reply, a 5xx, an HTTP 200 envelope error, a `code: 0` answer without a data object). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Upgraded Smart+ entity update result");

type UpdateSmartPlusEntityInput = z.infer<typeof UpdateSmartPlusEntityInputSchema>;
type UpdateSmartPlusEntityOutput = z.infer<typeof UpdateSmartPlusEntityOutputSchema>;

/** Ids in the payload that name another target than the call does. */
function targetConflicts(input: UpdateSmartPlusEntityInput) {
  return payloadTargetConflicts(input.data, [
    {
      argument: "entityId",
      value: input.entityId,
      fields: [getSmartPlusEntityConfig(input.entityType as SmartPlusEntityType).idField],
    },
    { argument: "advertiserId", value: input.advertiserId, fields: ["advertiser_id"] },
  ]);
}

export async function updateSmartPlusEntityLogic(
  input: UpdateSmartPlusEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateSmartPlusEntityOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  const entityType = input.entityType as SmartPlusEntityType;
  const dispatchedCapability = resolveSmartPlusUpdateCapability(entityType, input.data);

  if (input.dry_run === true) {
    const dryRun = await runSmartPlusUpdateDryRun(
      { entityType, entityId: input.entityId, data: input.data },
      tiktokService,
      context,
      TOOL_NAME
    );
    return {
      entityId: input.entityId,
      entityType,
      updated: false,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  // The write outcome (#422): a failure before the TikTok request is a refusal
  // with evidence; a failure of the request is classified by what TikTok answered
  // (tiktokWriteOutcomeOptions); anything that cannot show the write did not
  // happen is unknown.
  let dispatched = false;
  let writeStart = 0;
  try {
    assertNoTargetConflicts(targetConflicts(input));

    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

    if (Object.keys(input.data).length === 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "`data` must contain at least one field to update a TikTok Upgraded Smart+ entity."
      );
    }
    const errors = smartPlusUpdateErrors(input.data);
    if (errors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid update payload: ${errors.map((e) => e.message).join("; ")}`
      );
    }

    const pre = await captureSmartPlusEntity(tiktokService, entityType, input.entityId, context);
    const before = pre?.snapshot;

    dispatched = true;
    writeStart = markUpstreamRecords();
    const updated = await tiktokService.updateSmartPlusEntity(
      entityType,
      input.entityId,
      input.data,
      context
    );
    const writeOutcome = outcomeOfSuccessData(updated, "the update");

    let after = smartPlusSnapshotFromEntity(
      entityType,
      input.entityId,
      updated ?? {},
      await resolveTiktokCurrency(tiktokService, entityType, updated ?? {}, context),
      tiktokService.advertiserId
    );
    if (!after) {
      after = (await captureSmartPlusEntity(tiktokService, entityType, input.entityId, context))
        ?.snapshot;
    }

    return {
      entityId: input.entityId,
      entityType,
      updated: writeOutcome.state === "applied",
      timestamp: new Date().toISOString(),
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      dispatchedCapability,
      writeOutcome,
    };
  } catch (error) {
    throw attachWriteFailureOutcome(error, {
      dispatched,
      upstream: tiktokWriteOutcomeOptions(writeStart),
    });
  }
}

export function updateSmartPlusEntityResponseFormatter(
  result: UpdateSmartPlusEntityOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errorLines = validationErrors.length
      ? "\n" + validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n")
      : "";
    return [
      {
        type: "text" as const,
        text: `Dry run: mutation ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). The entity was NOT modified.${errorLines}\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Upgraded Smart+ ${result.entityType} ${result.entityId} updated successfully\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const updateSmartPlusEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UpdateSmartPlusEntityInputSchema,
  outputSchema: UpdateSmartPlusEntityOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "update_smart_plus_entity",
      // Status changes are not an update field here (they go through
      // tiktok_update_smart_plus_status), so the contract advertises the field
      // updates only.
      operation: ["update_budget", "update"],
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "tiktok_get_smart_plus_entity",
        argMap: { entityType: "entityType", advertiserId: "advertiserId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "tiktok.update_smart_plus_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Rename an Upgraded Smart+ campaign and change its budget",
      input: {
        entityType: "campaign",
        advertiserId: "1234567890",
        entityId: "1800123456789",
        data: { campaign_name: "Summer Sale 2027 (v2)", budget: 150 },
      },
    },
    {
      label: "Change an Upgraded Smart+ ad group's end time",
      input: {
        entityType: "adGroup",
        advertiserId: "1234567890",
        entityId: "1700123456789",
        data: { schedule_end_time: "2027-04-30 23:59:59" },
      },
    },
  ],
  logic: updateSmartPlusEntityLogic,
  responseFormatter: updateSmartPlusEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
