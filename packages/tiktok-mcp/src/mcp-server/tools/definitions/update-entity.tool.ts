// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  getEntityConfig,
  getEntityTypeEnum,
  type TikTokEntityType,
} from "../utils/entity-mapping.js";
import {
  runTiktokUpdateDryRun,
  resolveTiktokDispatchedCapability,
  symbolicValidate,
  updateStatusShapeErrors,
} from "../utils/dry-run.js";
import {
  captureTiktokEntity,
  captureTiktokSnapshot,
  resolveTiktokCurrency,
  snapshotFromTiktokEntity,
} from "../utils/capture-snapshot.js";
import { adUpdateShapeErrors } from "../../../services/tiktok/tiktok-service.js";
import {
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
import {
  outcomeOfSuccessData,
  tiktokWriteOutcomeOptions,
} from "../../../services/tiktok/write-outcome.js";
import { smartPlusTypeOf, routedUpdateFieldErrors } from "../utils/smart-plus-mapping.js";
import type { DryRunValidationError, RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralWriteToolAnnotations } from "@cesteral/shared";

const TOOL_NAME = "tiktok_update_entity";
const TOOL_TITLE = "Update TikTok Ads Entity";
const TOOL_DESCRIPTION = `Update a TikTok Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

TikTok uses POST for updates (\`{entity}/update/\`) with the entity ID in the body:
- **campaign / adGroup:** the body is \`advertiser_id\`, the entity ID and the fields in \`data\`.
  Campaign updates cannot change \`budget_mode\` (TikTok's CampaignUpdateBody has no such field).
- **ad:** the body is TikTok's AdUpdateBody: \`adgroup_id\` (from \`data\`, else read from the ad)
  and \`creatives: [{ ad_id, ...fields }]\`. Whether TikTok keeps creative fields the body omits is
  not documented, so include every creative field the ad should keep.

**Gotchas:**
- Use \`tiktok_bulk_update_status\` for status-only changes (more efficient)
- advertiser_id is automatically injected`;

export const UpdateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to update"),
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    entityId: z.string().min(1).describe("The entity ID to update"),
    data: z.record(z.string(), z.any()).describe("Fields to update as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the TikTok API. The underlying entity is never modified."
      ),
  })
  .describe("Parameters for updating a TikTok Ads entity");

export const UpdateEntityOutputSchema = z
  .object({
    entityId: z.string(),
    entityType: z.string(),
    updated: z.boolean(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The mutation was NOT applied."
    ),
    before: NormalizedEntitySnapshotSchema.optional().describe(
      "Pre-write canonical snapshot of the entity, captured at the start of the handler. Populated when the entity type is in canonical scope (campaign, adGroup, ad) and the read partner returns the entity. Undefined for out-of-scope types or when the pre-read fails."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-write canonical snapshot of the entity, normalized from the entity the TikTok update POST returns (re-read fallback). Undefined when the entity type is out of canonical scope or both reads fail."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to, derived from the `data` payload. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (TikTok answered `code: 0` with a data object), `refused` (with evidence: a check before any TikTok request, or a real 4xx answer in TikTok's own envelope with a throttle or access-token code) or `unknown` (a timeout, a lost reply, a 5xx, an HTTP 200 envelope error, a `code: 0` answer without a data object). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity update result");

type UpdateEntityInput = z.infer<typeof UpdateEntityInputSchema>;
type UpdateEntityOutput = z.infer<typeof UpdateEntityOutputSchema>;

/** Ids in the payload that name another target than the call does. */
function targetConflicts(input: UpdateEntityInput) {
  return payloadTargetConflicts(input.data, [
    {
      argument: "entityId",
      value: input.entityId,
      fields: [getEntityConfig(input.entityType as TikTokEntityType).idField],
    },
    { argument: "advertiserId", value: input.advertiserId, fields: ["advertiser_id"] },
  ]);
}

export async function updateEntityLogic(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateEntityOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);

  // The (operation, entityKind) this call resolves to — derived from the
  // `data` payload. Required on every governed response.
  const dispatchedCapability = resolveTiktokDispatchedCapability(input.entityType, input.data);

  if (input.dry_run === true) {
    const dryRun = await runTiktokUpdateDryRun(
      { entityType: input.entityType, entityId: input.entityId, data: input.data },
      tiktokService,
      context
    );
    return {
      entityId: input.entityId,
      entityType: input.entityType,
      updated: false,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  // The write outcome (#422): a failure before the TikTok request is a refusal
  // with evidence, a failure of the request is classified by what TikTok answered
  // (tiktokWriteOutcomeOptions), and anything that cannot show the write did not
  // happen is unknown. The factory carries the attached outcome onto the error
  // answer.
  let dispatched = false;
  let writeStart = 0;
  try {
    assertNoTargetConflicts(targetConflicts(input));

    // Fail fast on a mismatched account — but only on the real-execution path, so a
    // dry-run preview with a different id is allowed (matches the other write tools).
    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

    // Fail fast on an empty or invalid update payload before hitting the API,
    // applying the same symbolic validation the dry-run path uses (finding M3) so
    // a payload the tool reports "would FAIL" under dry-run can't execute for real.
    if (Object.keys(input.data).length === 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "`data` must contain at least one field to update a TikTok entity."
      );
    }
    const isStatusChange = "operation_status" in input.data;
    const refuseInvalid = (errors: DryRunValidationError[]) => {
      if (errors.length === 0) return;
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid update payload: ${errors.map((e) => e.message).join("; ")}`
      );
    };
    refuseInvalid([
      ...symbolicValidate(input.data),
      ...updateStatusShapeErrors(input.data),
      ...(input.entityType === "ad" && !isStatusChange
        ? adUpdateShapeErrors(input.entityId, input.data)
        : []),
    ]);

    // R3-U4: capture pre-state before mutating. Best-effort — out-of-scope
    // entity types and read failures leave `before` undefined.
    const pre = await captureTiktokEntity(tiktokService, input.entityType, input.entityId, context);
    const before = pre?.snapshot;
    // TikTok's legacy update endpoints refuse an Upgraded Smart+ entity that the
    // legacy read returns, so its change goes to the Smart+ one.
    const smartPlusType = smartPlusTypeOf(input.entityType, pre?.entity);
    refuseInvalid(routedUpdateFieldErrors(smartPlusType, input.data));

    // A status change (pause / resume) goes to {entity}/status/update/: TikTok's
    // update bodies have no operation_status (updateStatusShapeErrors), so sent
    // to {entity}/update/ it changed nothing while the call reported a pause.
    // The status endpoint returns no entity, so `after` is a re-read.
    if (isStatusChange) {
      dispatched = true;
      writeStart = markUpstreamRecords();
      const status = input.data.operation_status as "ENABLE" | "DISABLE";
      const answer = smartPlusType
        ? await tiktokService.updateSmartPlusStatus(
            smartPlusType,
            [input.entityId],
            status,
            context
          )
        : await tiktokService.updateEntityStatus(
            input.entityType as TikTokEntityType,
            [input.entityId],
            status,
            context
          );
      const writeOutcome = outcomeOfSuccessData(answer, "the status change");
      const after = await captureTiktokSnapshot(
        tiktokService,
        input.entityType,
        input.entityId,
        context
      );
      return {
        entityId: input.entityId,
        entityType: input.entityType,
        updated: writeOutcome.state === "applied",
        timestamp: new Date().toISOString(),
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        dispatchedCapability,
        writeOutcome,
      };
    }

    // TikTok's ad/update/ body needs the ad's adgroup_id (AdUpdateBody); the
    // pre-read already has it, so the service need not read the ad again. When
    // the pre-read failed, the service reads it itself.
    const preAdgroupId = pre?.entity.adgroup_id;
    dispatched = true;
    writeStart = markUpstreamRecords();
    const updated = smartPlusType
      ? await tiktokService.updateSmartPlusEntity(
          smartPlusType,
          input.entityId,
          input.data,
          context
        )
      : await tiktokService.updateEntity(
          input.entityType as TikTokEntityType,
          input.entityId,
          input.data,
          context,
          input.entityType === "ad" && preAdgroupId != null && String(preAdgroupId)
            ? { adgroupId: String(preAdgroupId) }
            : undefined
        );
    const writeOutcome = outcomeOfSuccessData(updated, "the update");

    // R3-U4: the TikTok update POST returns the updated entity — normalize it
    // directly, falling back to a re-read if the response shape is unexpected.
    // The POST may leave out the ancestor ids; take only those (never a value the
    // write could have changed) from the pre-read, so `after` keeps the account
    // and parents `before` has.
    const afterEntity: Record<string, unknown> = {
      ...(updated as unknown as Record<string, unknown>),
    };
    // A campaign's own campaign_name is a field the write can change, so it is an
    // ancestor only for ad groups and ads.
    const ancestorKeys =
      input.entityType === "campaign"
        ? ["advertiser_id"]
        : ["advertiser_id", "campaign_id", "campaign_name"];
    for (const key of ancestorKeys) {
      if (afterEntity[key] == null && pre?.entity[key] != null) afterEntity[key] = pre.entity[key];
    }
    let after = snapshotFromTiktokEntity(
      input.entityType,
      input.entityId,
      afterEntity,
      await resolveTiktokCurrency(tiktokService, input.entityType, afterEntity, context),
      tiktokService.advertiserId
    );
    if (!after) {
      after = await captureTiktokSnapshot(tiktokService, input.entityType, input.entityId, context);
    }

    return {
      entityId: input.entityId,
      entityType: input.entityType,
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

export function updateEntityResponseFormatter(result: UpdateEntityOutput): McpTextContent[] {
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
      text: `${result.entityType} ${result.entityId} ${result.updated ? "updated successfully" : "was sent the update, but TikTok did not confirm it"}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const updateEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UpdateEntityInputSchema,
  outputSchema: UpdateEntityOutputSchema,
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
      contractToolSlug: "update_entity",
      // `tiktok_update_entity` is a multi-operation dispatcher: callers change
      // status, budget, name, schedule, etc. via the `data` payload, so the
      // contract advertises every canonical op it can express.
      operation: ["update_budget", "pause", "resume", "update_status", "update"],
      // Governed scope is campaign, adGroup (ad-group-equivalent) and ad — the
      // entities carrying a canonical status snapshot. creative has no
      // canonical entity kind and is intentionally out of scope.
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "tiktok_get_entity",
        argMap: { entityType: "entityType", advertiserId: "advertiserId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "tiktok.update_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // R3-U4: `dry_run` is symbolic apply — TikTok exposes no native validate
      // / preview / draft mode. Validation runs symbolic business rules;
      // expected post-state is the read-partner snapshot shallow-merged with
      // the patch. `before` / `after` are captured pre-write and from the
      // entity the POST returns.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      // Contract promises the governance admission layer requires.
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Update campaign name and budget",
      input: {
        entityType: "campaign",
        advertiserId: "1234567890",
        entityId: "1800123456789",
        data: {
          campaign_name: "Updated Campaign Name",
          budget: 200,
        },
      },
    },
    {
      label: "Update ad group bid",
      input: {
        entityType: "adGroup",
        advertiserId: "1234567890",
        entityId: "1700123456789",
        data: {
          bid_price: 1.5,
        },
      },
    },
  ],
  logic: updateEntityLogic,
  responseFormatter: updateEntityResponseFormatter,
  // The dry run reads the current entity, so its expected post-state carries platform text. The text names only the entity type and ID.
  untrustedContent: {
    structuredPaths: ["$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
