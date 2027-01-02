// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  getEntityConfig,
  getSupportedEntityTypes,
  getEntityTypeEnum,
  type TikTokEntityType,
} from "../utils/entity-mapping.js";
import {
  runTiktokCreateDryRun,
  resolveTiktokCreateCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { resolveTiktokCurrency, snapshotFromTiktokEntity } from "../utils/capture-snapshot.js";
import {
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
  outcomeOfCreateData,
  tiktokWriteOutcomeOptions,
} from "../../../services/tiktok/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "tiktok_create_entity";
const TOOL_TITLE = "Create TikTok Ads Entity";
const TOOL_DESCRIPTION = `Create a new TikTok Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Sales, App Promotion and Lead Generation (cutoff 2027-01-01):** from 2027-01-01 TikTok's legacy create endpoints used here no longer create non-Search campaigns, or ad groups and ads under them, for the \`WEB_CONVERSIONS\` (Sales), \`APP_PROMOTION\` and \`LEAD_GENERATION\` objectives. Use \`tiktok_create_smart_plus_entity\` for those; its payloads differ. This tool stays the path for the other objectives, such as \`TRAFFIC\`.

**Key requirements by entity type:**
- **campaign**: requires \`campaign_name\`, \`objective_type\` (for example \`TRAFFIC\`); \`budget_mode\` and \`budget\` are used for budgeted campaigns
- **adGroup**: requires \`campaign_id\`, \`adgroup_name\`; TikTok commonly also requires scheduling, pacing, and optimization fields depending on objective and promotion type
- **ad**: requires \`adgroup_id\` and \`creatives\` per TikTok's \`AdCreateBody\`
- Creatives are not a separate entity in TikTok v1.3: set them on the ad via \`creatives[]\` (upload assets with \`tiktok_upload_image\` / \`tiktok_upload_video\`)

**Gotchas:**
- Budget values are in the advertiser's account currency
- Creation status fields use \`operation_status\` where supported
- advertiser_id is automatically injected`;

export const CreateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to create"),
    advertiserId: z
      .string()
      .min(1)
      .describe(
        "TikTok Advertiser ID (informational — the session-bound advertiser from authentication is used for API calls)"
      ),
    data: z.record(z.string(), z.any()).describe("Entity fields as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the creation and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created entity) without calling the TikTok API. No entity is created."
      ),
  })
  .describe("Parameters for creating a TikTok Ads entity");

export const CreateEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Created entity data (includes entity ID)"),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entity was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-create canonical snapshot, normalized from the created entity (in-scope kinds: campaign, ad_group, ad). Create has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the create did: `applied` (TikTok answered `code: 0` and named the created id), `refused` (with evidence: a check before any TikTok request, or a real 4xx answer in TikTok's own envelope with a throttle or access-token code) or `unknown` (a timeout, a lost reply, a 5xx, an HTTP 200 envelope error, a `code: 0` answer that names no created id). Present on every answer of a real create, error answers included; absent on a dry run, which creates nothing."
      ),
  })
  .describe("Entity creation result");

type CreateEntityInput = z.infer<typeof CreateEntityInputSchema>;
type CreateEntityOutput = z.infer<typeof CreateEntityOutputSchema>;

/** Ids in the payload that name another target than the call does. */
function targetConflicts(input: CreateEntityInput) {
  return payloadTargetConflicts(input.data, [
    { argument: "advertiserId", value: input.advertiserId, fields: ["advertiser_id"] },
  ]);
}

export async function createEntityLogic(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateEntityOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveTiktokCreateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runTiktokCreateDryRun(
      { entityType: input.entityType, data: input.data },
      tiktokService,
      context
    );
    return {
      entity: {},
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  // The write outcome (#422): a failure before the TikTok request is a refusal
  // with evidence; a failure of the request is classified by what TikTok answered
  // (tiktokWriteOutcomeOptions); anything that cannot show the create did not
  // happen is unknown.
  let dispatched = false;
  let writeStart = 0;
  try {
    assertNoTargetConflicts(targetConflicts(input));

    // Fail fast on a mismatched account — but only on the real-execution path, so a
    // dry-run preview with a different id is allowed (matches the other write tools).
    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

    // Fail fast on an empty or invalid create payload before hitting the API,
    // applying the same symbolic validation the dry-run path uses (finding 6.20).
    if (Object.keys(input.data).length === 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "`data` must contain at least one field to create a TikTok entity."
      );
    }
    const createValidationErrors = symbolicValidate(input.data);
    if (createValidationErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid create payload: ${createValidationErrors.map((e) => e.message).join("; ")}`
      );
    }

    dispatched = true;
    writeStart = markUpstreamRecords();
    const entity = (await tiktokService.createEntity(
      input.entityType as TikTokEntityType,
      input.data,
      context
    )) as unknown as Record<string, unknown>;
    const writeOutcome = outcomeOfCreateData(entity, `the ${input.entityType} create`);

    // Normalize the created entity for the canonical `after` snapshot. Create has
    // no `before`. Best-effort: undefined for out-of-scope kinds.
    // The created entity's own id field: an ad group or ad response also carries
    // its parents' ids (campaign_id first would name the campaign).
    // An out-of-scope kind (no entity config) gets no snapshot and must not throw.
    // `ad/create/` answers `{ ad_ids, creatives: [the new ads] }`, so one new ad is read from there.
    const ads = entity?.creatives;
    const made =
      input.entityType === "ad" && Array.isArray(ads) && ads.length === 1
        ? (ads[0] as Record<string, unknown>)
        : entity;
    const config = getSupportedEntityTypes().includes(input.entityType as TikTokEntityType)
      ? getEntityConfig(input.entityType as TikTokEntityType)
      : undefined;
    const createdId = String((config ? made?.[config.idField] : undefined) ?? made?.id ?? "");
    const after: NormalizedEntitySnapshot | undefined = snapshotFromTiktokEntity(
      input.entityType,
      createdId,
      made,
      await resolveTiktokCurrency(tiktokService, input.entityType, made, context),
      tiktokService.advertiserId
    );

    return {
      entity,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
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

export function createEntityResponseFormatter(result: CreateEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const outcome = result.dryRun.wouldSucceed ? "would succeed" : "would FAIL";
    const errs = result.dryRun.validationErrors.map((e) => e.message).join("; ");
    return [
      {
        type: "text" as const,
        text:
          `Dry-run: creating ${result.entityType} ${outcome}.` +
          (errs ? `\nValidation: ${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `${result.entityType} created successfully\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const createEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: CreateEntityInputSchema,
  outputSchema: CreateEntityOutputSchema,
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
      contractToolSlug: "create_entity",
      operation: ["create"],
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["advertiserId"],
      readPartner: {
        toolName: "tiktok_get_entity",
        argMap: { entityType: "entityType", advertiserId: "advertiserId" },
      },
      schemaVersion: 1,
      contractId: "tiktok.create_entity.v1",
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
      label: "Create a traffic campaign",
      input: {
        entityType: "campaign",
        advertiserId: "1234567890",
        data: {
          campaign_name: "Summer Sale 2026",
          objective_type: "TRAFFIC",
          budget_mode: "BUDGET_MODE_DAY",
          budget: 100,
        },
      },
    },
    {
      label: "Create an ad group",
      input: {
        entityType: "adGroup",
        advertiserId: "1234567890",
        data: {
          campaign_id: "1800123456789",
          adgroup_name: "US 25-44 Interest Targeting",
          placements: ["PLACEMENT_TIKTOK"],
          budget_mode: "BUDGET_MODE_DAY",
          budget: 50,
          schedule_type: "SCHEDULE_START_END",
          pacing: "PACING_MODE_SMOOTH",
          schedule_start_time: "2026-01-01 00:00:00",
          schedule_end_time: "2026-12-31 23:59:59",
          optimization_goal: "CLICK",
        },
      },
    },
  ],
  logic: createEntityLogic,
  responseFormatter: createEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.entity", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
