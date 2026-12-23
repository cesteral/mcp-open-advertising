// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { urnConflicts } from "../utils/payload-targets.js";
import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type LinkedInEntityType } from "../utils/entity-mapping.js";
import { adAccountUrnSchema, refineCreateAdAccountUrn } from "../utils/ad-account-param.js";
import {
  runLinkedInCreateDryRun,
  resolveLinkedInCreateCapability,
  symbolicValidate,
  creativeStatusFieldError,
} from "../utils/dry-run.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { snapshotFromLinkedInEntity } from "../utils/capture-snapshot.js";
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
  linkedinWriteOutcomeOptions,
  outcomeOfCreateAnswer,
} from "../../../services/linkedin/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "linkedin_create_entity";
const TOOL_TITLE = "Create LinkedIn Ads Entity";
const TOOL_DESCRIPTION = `Create a new LinkedIn Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Key requirements by entity type:**
- **campaignGroup**: requires \`name\`, \`account\` (URN), \`status\`
- **campaign**: requires \`name\`, \`campaignGroup\` and \`account\` (URNs), \`type\`, \`costType\`, \`unitCost\`, \`dailyBudget\` or \`totalBudget\`, \`locale\`, \`targetingCriteria\`, \`offsiteDeliveryEnabled\`, \`politicalIntent\`, \`status\` (\`objectiveType\` is optional)
- **creative**: pass \`adAccountUrn\`; \`data\` requires \`campaign\` (URN) and \`content\` (e.g. \`{ "reference": "urn:li:share:123" }\`), with optional \`name\`, \`intendedStatus\` (DRAFT, ACTIVE, …) and \`leadgenCallToAction\` (required for LEAD_GENERATION campaigns). A creative has no \`status\` and no writable \`account\`
- **conversionRule**: requires \`name\`, \`type\`, \`account\` (URN)

**Gotchas:**
- All entity IDs are URNs (e.g., urn:li:sponsoredAccount:123)
- Budget values use CurrencyAmount objects: \`{ "amount": "10.00", "currencyCode": "USD" }\`
- \`adAccountUrn\`, when given for a campaign, campaign group or conversion rule, must name the same account as \`data.account\`
- Writes are rate-limited at 3x read cost`;

export const CreateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to create"),
    adAccountUrn: adAccountUrnSchema.describe(
      "The ad account to create the entity in (e.g. urn:li:sponsoredAccount:123). Required for a creative, whose body has no writable account; for a campaign, campaign group or conversion rule data.account names it, and adAccountUrn must agree when both are given."
    ),
    data: z.record(z.string(), z.any()).describe("Entity fields as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the creation and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created entity) without calling the LinkedIn API. No entity is created."
      ),
  })
  .superRefine(refineCreateAdAccountUrn)
  .describe("Parameters for creating a LinkedIn Ads entity");

export const CreateEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Created entity (returns id/URN at minimum)"),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entity was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-create canonical snapshot, normalized from the created entity (in-scope kind: campaign). Create has no `before`."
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
  .describe("Entity creation result");

type CreateEntityInput = z.infer<typeof CreateEntityInputSchema>;
type CreateEntityOutput = z.infer<typeof CreateEntityOutputSchema>;

/**
 * The write outcome (#422, #444): a failure before the LinkedIn request is a
 * refusal with evidence; a failure of the request is classified by what LinkedIn
 * answered (`linkedinWriteOutcomeOptions`); a dry run states none.
 */
export async function createEntityLogic(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateEntityOutput> {
  if (input.dry_run === true) return runCreateEntity(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
    runCreateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runCreateEntity(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<CreateEntityOutput> {
  const { linkedInService } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveLinkedInCreateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runLinkedInCreateDryRun(
      { entityType: input.entityType, data: input.data },
      linkedInService,
      context
    );
    return {
      entity: {},
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, urnConflicts(input, input.data)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(urnConflicts(input, input.data));

  // Fail fast on an empty or invalid create payload before hitting the API,
  // applying the same symbolic validation the dry-run path uses (finding 6.20).
  if (Object.keys(input.data).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "`data` must contain at least one field to create a LinkedIn entity."
    );
  }
  const createValidationErrors = symbolicValidate(input.data);
  const creativeStatusError = creativeStatusFieldError(input.entityType, input.data);
  if (creativeStatusError) createValidationErrors.push(creativeStatusError);
  if (createValidationErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid create payload: ${createValidationErrors.map((e) => e.message).join("; ")}`
    );
  }

  markDispatched();
  const entity = (await linkedInService.createEntity(
    input.entityType as LinkedInEntityType,
    input.data,
    input.adAccountUrn,
    context
  )) as unknown as Record<string, unknown>;

  // Normalize the created entity for the canonical `after` snapshot (the create
  // response is the created resource). Create has no `before`. Best-effort.
  const createdUrn =
    typeof entity?.id === "string" ? entity.id : typeof entity?.urn === "string" ? entity.urn : "";
  const after: NormalizedEntitySnapshot | undefined = snapshotFromLinkedInEntity(
    input.entityType,
    createdUrn,
    entity
  );

  return {
    entity,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome: outcomeOfCreateAnswer(entity, "the create"),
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
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "create_entity",
      operation: ["create"],
      // Governed scope is `campaign`. campaignGroup / creative / conversionRule
      // are creatable but resolve canonicalEntityKind:null — still token-gated.
      entityKinds: ["campaign"],
      // Create has no top-level entity/account ID arg (the account URN lives in
      // `data`); the new URN is assigned by the server and returned in `entity`.
      entityIdArgs: [],
      readPartner: {
        toolName: "linkedin_get_entity",
        argMap: { entityType: "entityType" },
      },
      schemaVersion: 1,
      contractId: "linkedin_ads.create_entity.v1",
      // `dry_run` = symbolic validate + symbolic apply. `after` normalized from
      // the created entity (no `before`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Create a campaign group",
      input: {
        entityType: "campaignGroup",
        data: {
          name: "Q1 2026 Brand Awareness",
          account: "urn:li:sponsoredAccount:123456789",
          status: "DRAFT",
          totalBudget: { amount: "5000.00", currencyCode: "USD" },
          runSchedule: { start: 1735689600000, end: 1748476800000 },
        },
      },
    },
    {
      label: "Create a campaign",
      input: {
        entityType: "campaign",
        data: {
          name: "LinkedIn Awareness Campaign",
          campaignGroup: "urn:li:sponsoredCampaignGroup:987654321",
          account: "urn:li:sponsoredAccount:123456789",
          type: "SPONSORED_UPDATES",
          objectiveType: "BRAND_AWARENESS",
          costType: "CPM",
          unitCost: { amount: "10.00", currencyCode: "USD" },
          dailyBudget: { amount: "50.00", currencyCode: "USD" },
          locale: { country: "US", language: "en" },
          targetingCriteria: {
            include: {
              and: [{ or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:103644278"] } }],
            },
          },
          offsiteDeliveryEnabled: false,
          politicalIntent: "NOT_POLITICAL",
          status: "DRAFT",
        },
      },
    },
    {
      label: "Create a creative from an existing post",
      input: {
        entityType: "creative",
        adAccountUrn: "urn:li:sponsoredAccount:123456789",
        data: {
          campaign: "urn:li:sponsoredCampaign:111222333",
          content: { reference: "urn:li:share:6778045555198214144" },
          name: "Awareness creative A",
          intendedStatus: "DRAFT",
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
