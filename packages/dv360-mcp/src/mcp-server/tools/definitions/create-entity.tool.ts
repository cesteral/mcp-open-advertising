// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getSupportedEntityTypesDynamic,
  getEntityConfigDynamic,
  generateRelationshipDescription,
  validateEntityRelationships,
  getEntitySchemaForOperation,
  getRequiredFieldsFromSchema,
} from "../utils/entity-mapping-dynamic.js";
import { extractParentIds } from "../utils/entity-id-extraction.js";
import { createSimplifiedCreateEntityInputSchema } from "../utils/simplified-schemas.js";
import { addIdValidationIssues, mergeIdsIntoData } from "../utils/parent-id-validation.js";
import { idConflicts } from "../utils/id-conflicts.js";
import {
  advertiserSuppliesEuPoliticalAds,
  declaresEuPoliticalAds,
  euPoliticalAdsRequiredError,
} from "../utils/eu-political-ads.js";
import { runDv360CreateDryRun, resolveDv360CreateCapability } from "../utils/dry-run.js";
import { snapshotFromDv360Entity, resolveDv360Currency } from "../utils/capture-snapshot.js";
import {
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_create_entity";
const TOOL_TITLE = "Create DV360 Entity";

/**
 * Generate dynamic description that includes entity hierarchy information
 */
function generateToolDescription(): string {
  return "Create a DV360 entity. The payload is checked against the entity type's generated v4 schema before anything is sent; DV360 validates it again on create. adGroup create is only supported for Demand Gen ad groups. Use entity-schema://dv360/{entityType} and entity-examples://dv360/{entityType} before calling.";
}

const TOOL_DESCRIPTION = generateToolDescription();

const COMMON_PARENT_FIELD_DESCRIPTIONS: Record<string, string> = {
  partnerId: "Partner ID (top-level DV360 scope)",
  advertiserId: "Advertiser ID (required for most advertiser-scoped resources)",
  campaignId: "Campaign ID used for linking insertion orders and reports",
  insertionOrderId: "Insertion order ID used to scope line items",
  lineItemId: "Line item ID used for ad groups and creatives",
  adGroupId: "Ad group ID used for managing ads",
};

type EntityVariantSchema = z.ZodObject<any>;

function buildParentFieldSchema(fieldName: string, required: boolean): z.ZodTypeAny {
  const description =
    COMMON_PARENT_FIELD_DESCRIPTIONS[fieldName] ||
    `${fieldName} identifier required for hierarchical DV360 operations`;

  const baseSchema = z.string().min(1, `${fieldName} cannot be empty`).describe(description);

  return required ? baseSchema : baseSchema.optional();
}

function buildEntitySpecificInputSchema(entityType: string): EntityVariantSchema {
  const config = getEntityConfigDynamic(entityType);
  const relationshipDescription = generateRelationshipDescription(entityType);
  const requiredFields = getRequiredFieldsFromSchema(entityType);
  const requiredPreview = requiredFields.slice(0, 10);
  const previewSuffix = requiredFields.length > requiredPreview.length ? ", …" : "";
  const dataDescription = `Entity data to create (${entityType}). Required fields include: ${
    requiredPreview.join(", ") || "See schema"
  }${previewSuffix}.\n${relationshipDescription}`;

  const shape: Record<string, z.ZodTypeAny> = {
    entityType: z.literal(entityType).describe("Type of entity to create"),
  };

  const parentFieldNames = new Set([
    ...Object.keys(COMMON_PARENT_FIELD_DESCRIPTIONS),
    ...config.parentIds,
  ]);

  for (const fieldName of parentFieldNames) {
    shape[fieldName] = buildParentFieldSchema(fieldName, false);
  }

  shape.data = getEntitySchemaForOperation(entityType, "create").describe(dataDescription);

  return z.object(shape).passthrough();
}

function createInputSchema(): z.ZodType<any> {
  const variants = getSupportedEntityTypesDynamic().map((entityType) =>
    buildEntitySpecificInputSchema(entityType)
  );

  if (variants.length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      "No DV360 entity types are configured for create operation"
    );
  }

  if (variants.length === 1) {
    return variants[0].describe("Parameters for creating a DV360 entity");
  }

  return z
    .discriminatedUnion(
      "entityType",
      variants as [EntityVariantSchema, EntityVariantSchema, ...EntityVariantSchema[]]
    )
    .superRefine((parsed, ctx) => {
      // Zod 4 infers the variants (ZodObject<any>) as unknown-valued records.
      const input = parsed as { entityType: string; data?: unknown } & Record<string, unknown>;
      const mergedData = mergeIdsIntoData(
        input.entityType,
        input.data as Record<string, unknown>,
        input as Record<string, unknown>
      );

      addIdValidationIssues(ctx, {
        entityType: input.entityType,
        input: input as Record<string, unknown>,
        data: mergedData,
        operation: "create",
        requireEntityId: false,
      });

      const missingRelationships = validateEntityRelationships(
        input.entityType,
        mergedData as Record<string, any>
      );

      if (missingRelationships.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `Missing required parent relationship field(s): ${missingRelationships.join(", ")}`,
          path: ["data"],
        });
      }

      // DV360 API v4 requires optimizationObjective when creating insertion
      // orders. The generated schema can't express create-only requiredness
      // (the field is optional on the resource), so enforce it here.
      if (input.entityType === "insertionOrder" && mergedData.optimizationObjective == null) {
        ctx.addIssue({
          code: "custom",
          message:
            "DV360 API v4 requires `optimizationObjective` when creating insertion orders. " +
            "Set one of: CONVERSION, CLICK, BRAND_AWARENESS, CUSTOM, NO_OBJECTIVE.",
          path: ["data", "optimizationObjective"],
        });
      }
    })
    .describe("Parameters for creating a DV360 entity");
}

// Full validation schema (used server-side for validation)
const FullCreateEntityInputSchema = createInputSchema();

// Simplified schema for MCP tool registration (avoids stdio overflow)
export const CreateEntityInputSchema = createSimplifiedCreateEntityInputSchema().describe(
  "Create DV360 entity. Fetch entity-schema://dv360/{entityType} and entity-examples://dv360/{entityType} first."
);

/**
 * Output schema for create entity tool
 */
export const CreateEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Created entity data"),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entity was created."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-create canonical snapshot, normalized from the created entity (in-scope kinds: campaign, insertion_order, line_item). Create has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied`, `refused` (with evidence: a check before any DV360 request, or a DV360 4xx rejection in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the create). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity creation result");

type CreateEntityInput = z.infer<typeof CreateEntityInputSchema>;
type CreateEntityOutput = z.infer<typeof CreateEntityOutputSchema>;

/**
 * Create entity tool logic
 */
export async function createEntityLogic(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateEntityOutput> {
  // The write outcome (#422): a failure before the create request is a refusal
  // with evidence, a failure of the request is classified by what DV360
  // answered (services/dv360/write-outcome.ts).
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runCreateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runCreateEntity(
  input: CreateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<CreateEntityOutput> {
  // Server-side validation using full schema
  const validatedInput = FullCreateEntityInputSchema.parse(input);
  const conflicts = idConflicts(validatedInput as Record<string, unknown>, validatedInput.data);
  if (input.dry_run !== true) assertNoTargetConflicts(conflicts);
  const mergedData = mergeIdsIntoData(
    validatedInput.entityType,
    validatedInput.data,
    validatedInput as Record<string, unknown>
  );

  // Note: validateEntityRelationships is already called inside the superRefine
  // of FullCreateEntityInputSchema.parse(input) above, so no duplicate call needed.

  // Resolve services for this session
  const { dv360Service } = resolveSessionServices(sdkContext);

  // Extract parent IDs using utility
  const parentIds = extractParentIds(validatedInput);

  // The (operation, entityKind) this call resolves to. Required on every
  // governed response.
  const dispatchedCapability = resolveDv360CreateCapability(validatedInput.entityType);

  // A line item must state `containsEuPoliticalAds` unless its advertiser
  // supplies it (see utils/eu-political-ads.ts). The advertiser is read only
  // when the line item omits the field.
  const euDeclarationError =
    validatedInput.entityType === "lineItem" &&
    !declaresEuPoliticalAds(mergedData) &&
    !(await advertiserSuppliesEuPoliticalAds(dv360Service, parentIds.advertiserId, context))
      ? euPoliticalAdsRequiredError(parentIds.advertiserId)
      : undefined;

  if (input.dry_run === true) {
    const dryRun = await runDv360CreateDryRun(
      { entityType: validatedInput.entityType, ids: parentIds, data: mergedData },
      dv360Service,
      context,
      (entityType, data) => {
        const errors: DryRunValidationError[] = [];
        try {
          getEntitySchemaForOperation(entityType, "create").parse(data);
        } catch (err: any) {
          if (err?.issues && Array.isArray(err.issues)) {
            for (const issue of err.issues) {
              errors.push({
                code: issue.code ?? "ZOD",
                message: issue.message ?? String(err),
                field: Array.isArray(issue.path) ? issue.path.join(".") : undefined,
              });
            }
          } else {
            errors.push({ code: "ZOD", message: err?.message ?? String(err) });
          }
        }
        if (euDeclarationError) errors.push(euDeclarationError);
        return errors;
      }
    );
    return {
      entity: dryRun.expectedPostState
        ? (dryRun.expectedPostState as unknown as Record<string, any>)
        : {},
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, conflicts),
      dispatchedCapability,
    };
  }

  if (euDeclarationError) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, euDeclarationError.message);
  }

  // Create entity
  const entity = (await dv360Service.createEntity(
    validatedInput.entityType,
    parentIds,
    mergedData,
    context,
    () => {
      markDispatched();
    }
  )) as Record<string, any>;

  // Normalize the created entity for the canonical `after` snapshot. The new
  // entity carries its own ID under `<entityType>Id`; fold it into the ids so
  // `platformEntityId` reflects the created resource. Create has no `before`.
  const ownIdField = `${validatedInput.entityType}Id`;
  const newId = entity?.[ownIdField];
  const idsForAfter =
    typeof newId === "string" || typeof newId === "number"
      ? { ...parentIds, [ownIdField]: String(newId) }
      : parentIds;
  const currency = await resolveDv360Currency(
    dv360Service,
    validatedInput.entityType,
    parentIds,
    context
  );
  const after: NormalizedEntitySnapshot | undefined = snapshotFromDv360Entity(
    validatedInput.entityType,
    idsForAfter,
    entity ?? {},
    currency
  );

  return {
    entity,
    timestamp: new Date().toISOString(),
    ...(after ? { after } : {}),
    dispatchedCapability,
    // The create answered 2xx and its body parsed as the entity (the service
    // validates it), which is the documented success shape.
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Format response for MCP client
 */
export function createEntityResponseFormatter(result: CreateEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errorLines = validationErrors.length
      ? "\n" + validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n")
      : "";
    return [
      {
        type: "text" as const,
        text: `Dry run: create ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). No entity was created.${errorLines}\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `[OK] Entity created successfully\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

/**
 * Create Entity Tool Definition
 */
export const createEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: CreateEntityInputSchema,
  outputSchema: CreateEntityOutputSchema,
  inputExamples: [
    {
      label: "Create a campaign",
      input: {
        entityType: "campaign",
        advertiserId: "1234567",
        data: {
          displayName: "Q1 2025 Programmatic Campaign",
          entityStatus: "ENTITY_STATUS_ACTIVE",
          campaignGoal: {
            campaignGoalType: "CAMPAIGN_GOAL_TYPE_BRAND_AWARENESS",
            performanceGoal: {
              performanceGoalType: "PERFORMANCE_GOAL_TYPE_CPM",
              performanceGoalAmountMicros: "5000000",
            },
          },
          campaignFlight: {
            plannedSpendAmountMicros: "100000000000",
            plannedDates: { startDate: { year: 2025, month: 1, day: 15 } },
          },
          frequencyCap: {
            maxImpressions: 5,
            timeUnit: "TIME_UNIT_DAYS",
            timeUnitCount: 1,
          },
        },
      },
    },
    {
      label: "Create an insertion order",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567",
        campaignId: "9876543",
        data: {
          displayName: "IO - Display Prospecting",
          entityStatus: "ENTITY_STATUS_DRAFT",
          optimizationObjective: "CONVERSION",
          kpi: {
            kpiType: "KPI_TYPE_CPA",
            kpiAmountMicros: "20000000",
          },
          frequencyCap: {
            maxImpressions: 5,
            timeUnit: "TIME_UNIT_DAYS",
            timeUnitCount: 1,
          },
          pacing: {
            pacingPeriod: "PACING_PERIOD_FLIGHT",
            pacingType: "PACING_TYPE_EVEN",
          },
          budget: {
            budgetUnit: "BUDGET_UNIT_CURRENCY",
            automationType: "INSERTION_ORDER_AUTOMATION_TYPE_BUDGET",
            budgetSegments: [
              {
                budgetAmountMicros: "50000000000",
                dateRange: {
                  startDate: { year: 2025, month: 1, day: 15 },
                  endDate: { year: 2025, month: 3, day: 31 },
                },
              },
            ],
          },
        },
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "create_entity",
      operation: ["create"],
      // Governed scope mirrors `dv360_update_entity` — campaign /
      // insertion_order / line_item carry a canonical snapshot. The tool
      // accepts more DV360 types (creatives, ad groups, advertisers, …); those
      // resolve canonicalEntityKind: null and emit no snapshot.
      entityKinds: ["campaign", "insertion_order", "line_item"],
      entityIdArgs: ["advertiserId", "campaignId", "insertionOrderId", "lineItemId"],
      readPartner: {
        toolName: "dv360_get_entity",
        // `dv360_get_entity` requires the `entityType` discriminator (its only
        // unconditionally-required arg) to know which resource to read — map it
        // so the read is self-describing, not convention-derived (Risk #6). The
        // created id is supplied to the `after` read from the create response.
        argMap: {
          entityType: "entityType",
          advertiserId: "advertiserId",
          campaignId: "campaignId",
          insertionOrderId: "insertionOrderId",
          lineItemId: "lineItemId",
        },
      },
      schemaVersion: 1,
      contractId: "dv360.create_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // Symbolic create dry-run: the DV360 create Zod schema is the validator;
      // expected post-state is the would-be-created entity (no native validate
      // mode). `after` is normalized from the created resource (no `before`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: createEntityLogic,
  responseFormatter: createEntityResponseFormatter,
  // Create dry run is symbolic (no read; expectedPostState built from caller data), so $.dryRun is not declared.
  untrustedContent: {
    structuredPaths: ["$.entity", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
