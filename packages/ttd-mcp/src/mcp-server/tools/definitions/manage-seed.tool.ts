// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  McpError,
  JsonRpcErrorCode,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { ttdWriteOutcomeOptions } from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { graphqlAnswerErrorData, throwIfGraphqlErrors } from "../utils/graphql-errors.js";

const TOOL_NAME = "ttd_manage_seed";
const TOOL_TITLE = "TTD Manage Seed";
const TOOL_DESCRIPTION = `Manage audience seed segments in The Trade Desk via GraphQL.

Supports creating, updating, and retrieving seed definitions, setting a default seed for an advertiser, and attaching/detaching a seed from a campaign.

### Operations
- **create** — Create a new audience seed for an advertiser (requires \`advertiserId\` + \`data\`)
- **update** — Update an existing seed's properties (requires \`seedId\` + \`data\`)
- **get** — Retrieve seed details including status and active ID count (requires \`seedId\`)
- **set_default_advertiser** — Set a seed as the default for an advertiser (requires \`advertiserId\` + \`seedId\`)
- **attach_to_campaign** — Attach or detach a seed from a campaign (requires \`campaignId\` + \`seedId\`; set \`seedId\` to null in \`data\` to detach)

### Notes
- \`get\` returns \`statusEnum\`, \`activeIds\`, \`isDefault\` and \`lowCount\`. TTD serves a seed's \`quality\` only through \`advertiser.seeds\`; use \`ttd_graphql_query\` for it and for other seed fields
- \`create\` answers only the new seed's id
- \`data\` for create needs \`name\`; seed audiences go in \`targetingData\` (e.g. \`{ firstPartyInclusionIds: [...] }\`)`;

// The selections below follow TTD's published GraphQL schema (OpenTTD Platform
// reference, "Seed" area; read 2026-12-17): `seedCreate` answers
// `PayloadWithErrorsOfSeedCreateReturn { data: SeedCreateReturn, userErrors }`,
// and `SeedCreateReturn` has only `id`. `seedUpdate` answers
// `PayloadWithErrorsOfSeed { data: Seed, userErrors }`. On `Seed`, `status` is
// deprecated for `statusEnum`, the active id count is `activeIds` (there is no
// `activeSeedIdCount`), and `quality` is "available only via advertiser.seeds".
const SEED_CREATE_MUTATION = `mutation SeedCreate($input: SeedCreateInput!) {
  seedCreate(input: $input) {
    data {
      id
    }
    userErrors {
      field
      message
    }
  }
}`;

const SEED_UPDATE_MUTATION = `mutation SeedUpdate($input: SeedUpdateInput!) {
  seedUpdate(input: $input) {
    data {
      id
      name
      statusEnum
    }
    userErrors {
      field
      message
    }
  }
}`;

const ADVERTISER_SET_DEFAULT_SEED_MUTATION = `mutation AdvertiserSetDefaultSeed($input: AdvertiserSetDefaultSeedInput!) {
  advertiserSetDefaultSeed(input: $input) {
    data {
      id
    }
    userErrors {
      field
      message
    }
  }
}`;

const CAMPAIGN_UPDATE_SEED_MUTATION = `mutation CampaignUpdateSeed($input: CampaignUpdateSeedInput!) {
  campaignUpdateSeed(input: $input) {
    data {
      id
    }
    userErrors {
      field
      message
    }
  }
}`;

const GET_SEED_QUERY = `query GetSeed($id: ID!) {
  seed(id: $id) {
    id
    name
    statusEnum
    activeIds
    isDefault
    lowCount
  }
}`;

export const ManageSeedInputSchema = z
  .object({
    operation: z
      .enum(["create", "update", "get", "set_default_advertiser", "attach_to_campaign"])
      .describe("Seed management operation to perform"),
    seedId: z
      .string()
      .optional()
      .describe("Required for update, get, set_default_advertiser, attach_to_campaign"),
    advertiserId: z.string().optional().describe("Required for create and set_default_advertiser"),
    campaignId: z.string().optional().describe("Required for attach_to_campaign"),
    data: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Seed payload for create/update: `name` (required for create) and `targetingData`, e.g. `{ firstPartyInclusionIds: [...] }`"
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the operation and returns an EffectDryRunResult under `dryRun` (expected effect = the seed operation) without calling the TTD API. No seed is changed."
      ),
  })
  .superRefine((val, ctx) => {
    if (
      (val.operation === "update" ||
        val.operation === "get" ||
        val.operation === "set_default_advertiser" ||
        val.operation === "attach_to_campaign") &&
      !val.seedId
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "seedId is required for this operation",
        path: ["seedId"],
      });
    }
    if (val.operation === "create" && !val.advertiserId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "advertiserId is required for create",
        path: ["advertiserId"],
      });
    }
    if (val.operation === "create" && !val.data) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "data is required for create",
        path: ["data"],
      });
    }
    if (val.operation === "set_default_advertiser" && !val.advertiserId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "advertiserId is required for set_default_advertiser",
        path: ["advertiserId"],
      });
    }
    if (val.operation === "attach_to_campaign" && !val.campaignId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "campaignId is required for attach_to_campaign",
        path: ["campaignId"],
      });
    }
  });

export const ManageSeedOutputSchema = z.object({
  operation: z.string().describe("The operation that was performed"),
  seedId: z.string().optional().describe("ID of the seed affected"),
  result: z.record(z.string(), z.any()).optional().describe("Data returned by the API"),
  timestamp: z.string().datetime(),
  dryRun: EffectDryRunResultSchema.optional().describe(
    "Present only when the request was made with `dry_run: true`. No seed was changed."
  ),
  effect: EffectResultSchema.optional().describe(
    "Effect-class result identity (effectKind `seed_managed` + scalar audit summary incl. the sub-operation). Present on a confirmed execute."
  ),
  dispatchedCapability: DispatchedCapabilitySchema.describe(
    "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; a seed is not a canonical entity). Present on every response."
  ),
  writeOutcome: writeOutcomeSchema
    .optional()
    .describe(
      "What a create, update, set_default_advertiser or attach_to_campaign did: `applied` (TTD answered 200 with the written object and no errors), `refused` (with evidence: a check before any TTD request; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 200 with GraphQL errors or without the written object). Absent on `get` and on a dry run, which write nothing."
    ),
});

type ManageSeedInput = z.infer<typeof ManageSeedInputSchema>;
type ManageSeedOutput = z.infer<typeof ManageSeedOutputSchema>;

/** The seed, advertiser and campaign are the arguments'; `data` never replaces them. */
function targetConflicts(input: ManageSeedInput) {
  return payloadTargetConflicts(input.data, [
    { argument: "seedId", value: input.seedId, fields: ["id", "seedId"] },
    { argument: "advertiserId", value: input.advertiserId, fields: ["advertiserId"] },
    { argument: "campaignId", value: input.campaignId, fields: ["campaignId"] },
  ]);
}

function throwIfUserErrors(userErrors: unknown[], defaultMessage: string): void {
  if (userErrors.length === 0) return;
  const messages = userErrors.map((e: any) => e.message ?? JSON.stringify(e)).join("; ");
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `${defaultMessage}: ${messages}`,
    graphqlAnswerErrorData({ userErrors })
  );
}

/**
 * The write outcome (#422): a failure before the GraphQL request is a refusal
 * with evidence; a request that was sent is `applied` only when TTD's 200 carries
 * the written object and no errors, and `unknown` otherwise. A dry run and a
 * `get` write nothing and state none.
 */
export async function manageSeedLogic(
  input: ManageSeedInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ManageSeedOutput> {
  if (input.dry_run === true || input.operation === "get") {
    return runManageSeed(input, context, sdkContext, () => 0);
  }
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runManageSeed(input, context, sdkContext, markDispatched)
  );
}

async function runManageSeed(
  input: ManageSeedInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<ManageSeedOutput> {
  const timestamp = new Date().toISOString();

  // Effect-class write: a seed is not a canonical entity, so there is no
  // before/after snapshot — the operation is governed as a single effect.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      operation: input.operation,
      seedId: input.seedId,
      timestamp,
      dryRun: withTargetConflicts(buildSeedEffectDryRun(input.operation), targetConflicts(input)),
      dispatchedCapability,
    };
  }

  if (input.operation !== "get") assertNoTargetConflicts(targetConflicts(input));

  const { ttdService } = resolveSessionServices(sdkContext);

  let seedId: string | undefined;
  let resultData: Record<string, any> | undefined;

  switch (input.operation) {
    case "create": {
      markDispatched();
      const result = (await ttdService.graphqlQuery(
        SEED_CREATE_MUTATION,
        { input: { ...input.data, advertiserId: input.advertiserId } },
        context
      )) as Record<string, any>;

      throwIfGraphqlErrors(result, "Failed to create seed");

      const payload = result.data?.seedCreate;
      throwIfUserErrors(payload?.userErrors ?? [], "Seed creation failed");

      const seedData = payload?.data as Record<string, any>;
      seedId = seedData?.id as string | undefined;
      resultData = seedData;
      break;
    }

    case "update": {
      markDispatched();
      const result = (await ttdService.graphqlQuery(
        SEED_UPDATE_MUTATION,
        { input: { ...input.data, id: input.seedId } },
        context
      )) as Record<string, any>;

      throwIfGraphqlErrors(result, "Failed to update seed");

      const payload = result.data?.seedUpdate;
      throwIfUserErrors(payload?.userErrors ?? [], "Seed update failed");

      const seedData = payload?.data as Record<string, any>;
      seedId = (seedData?.id ?? input.seedId) as string | undefined;
      resultData = seedData;
      break;
    }

    case "get": {
      const result = (await ttdService.graphqlQuery(
        GET_SEED_QUERY,
        { id: input.seedId },
        context
      )) as Record<string, any>;

      throwIfGraphqlErrors(result, "Failed to get seed");

      const seedData = result.data?.seed as Record<string, any>;
      seedId = (seedData?.id ?? input.seedId) as string | undefined;
      resultData = seedData;
      break;
    }

    case "set_default_advertiser": {
      markDispatched();
      const result = (await ttdService.graphqlQuery(
        ADVERTISER_SET_DEFAULT_SEED_MUTATION,
        { input: { advertiserId: input.advertiserId, seedId: input.seedId } },
        context
      )) as Record<string, any>;

      throwIfGraphqlErrors(result, "Failed to set default seed");

      const payload = result.data?.advertiserSetDefaultSeed;
      throwIfUserErrors(payload?.userErrors ?? [], "Set default seed failed");

      seedId = input.seedId;
      resultData = payload?.data as Record<string, any>;
      break;
    }

    case "attach_to_campaign": {
      markDispatched();
      const result = (await ttdService.graphqlQuery(
        CAMPAIGN_UPDATE_SEED_MUTATION,
        { input: { campaignId: input.campaignId, seedId: input.seedId } },
        context
      )) as Record<string, any>;

      throwIfGraphqlErrors(result, "Failed to attach seed to campaign");

      const payload = result.data?.campaignUpdateSeed;
      throwIfUserErrors(payload?.userErrors ?? [], "Campaign seed attachment failed");

      seedId = input.seedId;
      resultData = payload?.data as Record<string, any>;
      break;
    }
  }

  // Effect summary carries audit identity only (sub-operation + seed id) —
  // never the raw `data` payload.
  const effect: EffectResult = {
    effectKind: "seed_managed",
    summary: { operation: input.operation, ...(seedId ? { seed_id: seedId } : {}) },
  };

  return {
    operation: input.operation,
    seedId,
    result: resultData,
    timestamp,
    effect,
    dispatchedCapability,
    ...(input.operation === "get"
      ? {}
      : {
          // Only a written object in the 200 confirms the mutation; a create must
          // also name the new seed.
          writeOutcome:
            resultData && typeof resultData === "object" && (input.operation !== "create" || seedId)
              ? writeOutcomeApplied()
              : writeOutcomeUnknown(
                  "TTD answered 200 without the written object, so the answer does not confirm the write"
                ),
        }),
  };
}

/**
 * Symbolic effect dry-run for `ttd_manage_seed`. Per-operation required fields
 * (seedId / advertiserId / campaignId / data) are enforced by the input
 * schema's superRefine, so a well-formed call always passes; the projected
 * effect is the seed operation. Pure (no I/O); never includes the raw `data`.
 */
function buildSeedEffectDryRun(operation: ManageSeedInput["operation"]): EffectDryRunResult {
  const expectedEffect: EffectResult = {
    effectKind: "seed_managed",
    summary: { operation },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: true,
      validationErrors: [],
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function manageSeedResponseFormatter(result: ManageSeedOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: seed ${result.operation} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No seed was changed.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }

  const lines: string[] = [];

  switch (result.operation) {
    case "create":
      lines.push(`Seed created successfully.`);
      if (result.seedId) lines.push(`Seed ID: ${result.seedId}`);
      break;
    case "update":
      lines.push(`Seed updated successfully.`);
      if (result.seedId) lines.push(`Seed ID: ${result.seedId}`);
      break;
    case "get": {
      lines.push(`Seed details retrieved.`);
      if (result.seedId) lines.push(`Seed ID: ${result.seedId}`);
      const r = result.result ?? {};
      if (r.name) lines.push(`Name: ${r.name}`);
      if (r.statusEnum) lines.push(`Status: ${r.statusEnum}`);
      if (r.activeIds !== undefined && r.activeIds !== null)
        lines.push(`Active IDs: ${r.activeIds}`);
      if (r.isDefault !== undefined) lines.push(`Default for advertiser: ${r.isDefault}`);
      if (r.lowCount === true) lines.push(`Low active ID count: true`);
      break;
    }
    case "set_default_advertiser":
      lines.push(`Default seed set for advertiser.`);
      if (result.seedId) lines.push(`Seed ID: ${result.seedId}`);
      break;
    case "attach_to_campaign":
      lines.push(`Seed attached to campaign.`);
      if (result.seedId) lines.push(`Seed ID: ${result.seedId}`);
      if (result.result?.id) lines.push(`Campaign ID: ${result.result.id}`);
      break;
    default:
      lines.push(`Operation "${result.operation}" completed.`);
  }

  if (result.result) {
    lines.push(`\nRaw result:\n${JSON.stringify(result.result, null, 2)}`);
  }

  lines.push(`\nTimestamp: ${result.timestamp}`);

  return [{ type: "text" as const, text: lines.join("\n") }];
}

export const manageSeedTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ManageSeedInputSchema,
  outputSchema: ManageSeedOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "manage_seed",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["seedId"],
      schemaVersion: 1,
      contractId: "ttd.manage_seed.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Create a new audience seed",
      input: {
        operation: "create",
        advertiserId: "adv123abc",
        data: {
          name: "High-Value Users",
          targetingData: { firstPartyInclusionIds: ["123456789"] },
        },
      },
    },
    {
      label: "Get seed details",
      input: {
        operation: "get",
        seedId: "seed456def",
      },
    },
    {
      label: "Set default seed for an advertiser",
      input: {
        operation: "set_default_advertiser",
        advertiserId: "adv123abc",
        seedId: "seed456def",
      },
    },
    {
      label: "Attach seed to a campaign",
      input: {
        operation: "attach_to_campaign",
        campaignId: "camp789ghi",
        seedId: "seed456def",
      },
    },
  ],
  logic: manageSeedLogic,
  responseFormatter: manageSeedResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
