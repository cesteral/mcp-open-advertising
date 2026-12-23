// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type SnapchatEntityType } from "../utils/entity-mapping.js";
import {
  runSnapchatCreateDryRun,
  resolveSnapchatCreateCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import {
  McpError,
  JsonRpcErrorCode,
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
import { resolveSnapchatCurrency, snapshotFromSnapchatEntity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
} from "@cesteral/shared";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { snapchatPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "snapchat_create_entity";
const TOOL_TITLE = "Create Snapchat Ads Entity";
const TOOL_DESCRIPTION = `Create a new Snapchat Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Key requirements by entity type:**
- **campaign**: requires \`name\`, \`status\`, \`start_time\`, \`objective_v2_properties\` (e.g. \`{ "objective_v2_type": "TRAFFIC" }\`; types: AWARENESS_AND_ENGAGEMENT, APP_PROMOTION, TRAFFIC, SALES; add \`promotion_type\` such as APP_INSTALL for APP_PROMOTION), and either \`daily_budget_micro\` or \`lifetime_spend_cap_micro\`. The legacy \`objective\` attribute is auto-translated by Snap; do not send it.
- **adGroup**: requires \`campaignId\` + \`name\`, \`status\`, \`type\` (SNAP_ADS, LENS or FILTER), \`placement_v2\` (e.g. \`{ "config": "AUTOMATIC", "platforms": ["SNAPCHAT"] }\`; \`snapchat_positions\` only with \`config: "CUSTOM"\`), \`billing_event\`, \`bid_strategy\`, \`targeting\`, \`optimization_goal\`, and a supported budget field. The legacy \`placement\` attribute is rejected by Snap.
- **ad**: requires \`adSquadId\` + \`name\`, \`creative_id\`, \`type\`, \`status\`
- **creative**: requires fields matching the chosen creative type, such as \`name\`, \`type\`, \`brand_name\`, \`headline\`, \`call_to_action\`, and media or destination properties

**Parent IDs (top-level params — injected into the request body for you):**
- \`campaign\` / \`creative\`: \`adAccountId\` → injected as \`ad_account_id\`
- \`adGroup\`: \`campaignId\` (routes to /v1/campaigns/{id}/adsquads) → injected as \`campaign_id\`
- \`ad\`: \`adSquadId\` (routes to /v1/adsquads/{id}/ads) → injected as \`ad_squad_id\`
If \`data\` already carries the field it must match the top-level param; if the param is omitted, \`data\`'s value is used.

**Gotchas:**
- Budget values are in micro-currency (multiply by 1,000,000 — e.g., $10 = 10000000)`;

export const CreateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to create"),
    adAccountId: z.string().min(1).describe("Snapchat Advertiser ID"),
    campaignId: z
      .string()
      .optional()
      .describe("Campaign ID — required when entityType is 'adGroup'"),
    adSquadId: z.string().optional().describe("Ad Squad ID — required when entityType is 'ad'"),
    data: z.record(z.string(), z.any()).describe("Entity fields as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the creation and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created entity) without calling the Snapchat API. No entity is created."
      ),
  })
  .describe("Parameters for creating a Snapchat Ads entity");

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
        "What the write did: `applied` (Snapchat confirmed the sub-request: SUCCESS with the entity), `refused` (with evidence: a check before any Snapchat write request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is Snapchat's `request_id` when it sent one."
      ),
  })
  .describe("Entity creation result");

type CreateEntityInput = z.infer<typeof CreateEntityInputSchema>;
type CreateEntityOutput = z.infer<typeof CreateEntityOutputSchema>;

function targetConflicts(input: CreateEntityInput) {
  return snapchatPayloadConflicts(input, input.data);
}

/**
 * The write outcome (#422, #444): a failure before the create request leaves is
 * a refusal with evidence, a failure of the request is `unknown` (no 4xx is a
 * definitive rejection, see docs/write-outcome.md), and a confirmed create is
 * `applied`. The factory carries the attached outcome onto the error answer.
 */
export async function createEntityLogic(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateEntityOutput> {
  return withSnapchatWriteOutcome((markDispatched) =>
    runCreateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runCreateEntity(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<CreateEntityOutput> {
  const { snapchatService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");
  const dispatchedCapability = resolveSnapchatCreateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runSnapchatCreateDryRun(
      { entityType: input.entityType, data: input.data },
      snapchatService,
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

  assertNoTargetConflicts(targetConflicts(input));

  const filters: Record<string, string> = { adAccountId: input.adAccountId };
  if (input.campaignId) filters.campaignId = input.campaignId;
  if (input.adSquadId) filters.adSquadId = input.adSquadId;

  // Fail fast on an empty or invalid create payload before hitting the API,
  // applying the same symbolic validation the dry-run path uses (finding 6.20).
  if (Object.keys(input.data).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "`data` must contain at least one field to create a Snapchat entity."
    );
  }
  const createValidationErrors = symbolicValidate(input.data);
  if (createValidationErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid create payload: ${createValidationErrors.map((e) => e.message).join("; ")}`
    );
  }

  const entity = (await snapchatService.createEntity(
    input.entityType as SnapchatEntityType,
    filters,
    input.data,
    context,
    { onSend: markDispatched }
  )) as unknown as Record<string, unknown>;
  // The service throws on a sub-request Snapchat did not confirm, so an entity
  // here is a confirmed create.
  const writeOutcome = writeOutcomeApplied(confirmedWriteRequestId(entity));

  // Normalize the created entity for the canonical `after` snapshot. Create has
  // no `before`. Best-effort: undefined for out-of-scope kinds.
  const createdId = String(entity?.id ?? "");
  const after: NormalizedEntitySnapshot | undefined = snapshotFromSnapchatEntity(
    input.entityType,
    createdId,
    entity,
    await resolveSnapchatCurrency(snapchatService, input.entityType, entity, context)
  );

  return {
    entity,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome,
  };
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
      platform: "snapchat",
      contractPlatformSlug: "snapchat",
      contractToolSlug: "create_entity",
      operation: ["create"],
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["adAccountId"],
      readPartner: {
        toolName: "snapchat_get_entity",
        argMap: { entityType: "entityType", adAccountId: "adAccountId" },
      },
      schemaVersion: 1,
      contractId: "snapchat.create_entity.v1",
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
        adAccountId: "1234567890",
        data: {
          name: "Summer Sale 2026",
          objective_v2_properties: { objective_v2_type: "TRAFFIC" },
          daily_budget_micro: 10000000,
          status: "ACTIVE",
          start_time: "2026-01-01T00:00:00Z",
        },
      },
    },
    {
      label: "Create an ad group",
      input: {
        entityType: "adGroup",
        adAccountId: "1234567890",
        campaignId: "1800123456789",
        data: {
          name: "US 25-44 Interest Targeting",
          placement_v2: { config: "AUTOMATIC", platforms: ["SNAPCHAT"] },
          type: "SNAP_ADS",
          billing_event: "IMPRESSION",
          bid_strategy: "LOWEST_COST_WITH_MAX_BID",
          daily_budget_micro: 5000000,
          optimization_goal: "IMPRESSIONS",
          bid_micro: 1000000,
          status: "ACTIVE",
          targeting: {
            geos: [{ country_code: "us" }],
          },
          start_time: "2026-01-01T00:00:00Z",
          end_time: "2026-12-31T23:59:59Z",
        },
      },
    },
  ],
  logic: createEntityLogic,
  responseFormatter: createEntityResponseFormatter,
  // dryRun not declared: runSnapchatCreateDryRun is purely symbolic over caller data (no read).
  untrustedContent: {
    structuredPaths: ["$.entity", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
