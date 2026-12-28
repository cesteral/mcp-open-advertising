// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { targetConflictsOf, Cm360ProfileIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { formatEuPoliticalAdsWarning } from "../utils/eu-political-ads.js";
import { getEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
import {
  runCm360CreateDryRun,
  resolveCm360CreateCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { snapshotFromCm360Entity } from "../utils/capture-snapshot.js";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { cm360WriteOutcomeOptions, hasEntityId } from "../../../services/cm360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "cm360_create_entity";
const TOOL_TITLE = "Create CM360 Entity";
const TOOL_DESCRIPTION = `Create a new Campaign Manager 360 entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Provide the entity data as a JSON object. Required fields vary by entity type — refer to CM360 API v5 documentation.`;

export const CreateEntityInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to create"),
    data: z
      .record(z.string(), z.any())
      .describe("Entity data to create (fields vary by entity type)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the creation and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created entity) without calling the CM360 API. No entity is created."
      ),
  })
  .describe("Parameters for creating a CM360 entity");

export const CreateEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Created entity data"),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entity was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-create canonical snapshot, normalized from the created entity (in-scope kinds: campaign, ad). Create has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (CM360 answered 2xx with the created entity, which carries its `id`), `refused` (a check before any CM360 request, or a 4xx whose CM360 error reason the vendor documents as a failed request, see docs/write-outcome.md) or `unknown` (a timeout, a lost reply, any other 4xx, a 5xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity creation result");

type CreateEntityInput = z.infer<typeof CreateEntityInputSchema>;
type CreateEntityOutput = z.infer<typeof CreateEntityOutputSchema>;

export async function createEntityLogic(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateEntityOutput> {
  // The write outcome (#422): a failure before the create request is a refusal
  // with evidence, a failure of the request is `unknown` (CM360 has no grounded
  // definitive-rejection set, see services/cm360/write-outcome.ts); a dry run
  // states none.
  if (input.dry_run === true) return runCreateEntity(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
    runCreateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runCreateEntity(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<CreateEntityOutput> {
  const { cm360Service } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveCm360CreateCapability(input.entityType);

  if (input.dry_run === true) {
    const dryRun = await runCm360CreateDryRun(
      { entityType: input.entityType, profileId: input.profileId, data: input.data },
      cm360Service,
      context
    );
    return {
      entity: {},
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflictsOf(input, input.data)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflictsOf(input, input.data));

  // Fail fast on an empty or invalid create payload before hitting the API,
  // applying the same symbolic validation the dry-run path uses (finding 6.20).
  if (Object.keys(input.data).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "`data` must contain at least one field to create a CM360 entity."
    );
  }
  const createValidationErrors = symbolicValidate(input.data);
  if (createValidationErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid create payload: ${createValidationErrors.map((e) => e.message).join("; ")}`
    );
  }

  const entity = (await cm360Service.createEntity(
    input.entityType as CM360EntityType,
    input.profileId,
    input.data,
    context,
    () => {
      markDispatched();
    }
  )) as unknown as Record<string, any>;

  // Normalize the created entity for the canonical `after` snapshot. Create has
  // no `before`. Best-effort: undefined for out-of-scope kinds.
  const createdId = String(entity?.id ?? "");
  const after: NormalizedEntitySnapshot | undefined = snapshotFromCm360Entity(
    input.entityType,
    createdId,
    entity,
    input.profileId
  );

  return {
    entity,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    // CM360 answers an insert with the created resource, which carries its id.
    // Any other 2xx body does not confirm the create.
    writeOutcome: hasEntityId(entity)
      ? writeOutcomeApplied()
      : writeOutcomeUnknown(
          "CM360 answered 2xx without the created entity's id, so the create is not confirmed"
        ),
  };
}

export function createEntityResponseFormatter(
  result: CreateEntityOutput,
  input?: Pick<CreateEntityInput, "entityType" | "data">
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errorLines = validationErrors.length
      ? "\n" + validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n")
      : "";
    const warning = input ? formatEuPoliticalAdsWarning(input.entityType, [input.data]) : "";
    return [
      {
        type: "text" as const,
        text: `Dry run: creating ${result.entityType} ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). No entity was created.${errorLines}${warning}\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Entity created successfully\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
    destructiveHint: false,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "create_entity",
      operation: ["create"],
      // Governed scope mirrors `cm360_update_entity` — campaign + ad carry a
      // canonical snapshot. floodlightActivity / creative / placement and the
      // other CM360 types are out of scope (resolve canonicalEntityKind: null,
      // no snapshot).
      entityKinds: ["campaign", "ad"],
      entityIdArgs: ["profileId"],
      readPartner: {
        toolName: "cm360_get_entity",
        argMap: { entityType: "entityType", profileId: "profileId" },
      },
      schemaVersion: 1,
      contractId: "cm360.create_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // Symbolic create dry-run — CM360 has no native validate mode. Validation
      // runs symbolic status-boolean rules; expected post-state is the
      // would-be-created entity. `after` is normalized from the created entity
      // (create has no `before`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Create a campaign",
      input: {
        profileId: "123456",
        entityType: "campaign",
        data: {
          name: "Q1 2026 Brand Campaign",
          advertiserId: "789012",
          startDate: "2026-01-15",
          endDate: "2026-03-31",
        },
      },
    },
    {
      label: "Create a floodlight activity",
      input: {
        profileId: "123456",
        entityType: "floodlightActivity",
        data: {
          name: "Purchase Confirmation",
          floodlightConfigurationId: "456789",
          floodlightActivityGroupId: "111222",
          expectedUrl: "https://example.com/purchase",
          countingMethod: "STANDARD_COUNTING",
        },
      },
    },
  ],
  logic: createEntityLogic,
  responseFormatter: createEntityResponseFormatter,
  // The create dry run is symbolic (built from the caller's payload over an empty base, no read), so $.dryRun is not declared.
  untrustedContent: {
    structuredPaths: ["$.entity", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
