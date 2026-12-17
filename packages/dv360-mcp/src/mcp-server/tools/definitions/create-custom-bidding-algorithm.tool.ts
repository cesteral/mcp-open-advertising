// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { ensureRequiredFieldValue } from "../utils/elicitation.js";

const TOOL_NAME = "dv360_create_custom_bidding_algorithm";
const TOOL_TITLE = "Create Custom Bidding Algorithm";

const TOOL_DESCRIPTION = `Create a new custom bidding algorithm in DV360 (Tier 2 workflow tool).

**Algorithm Types:**
- SCRIPT_BASED: Custom JavaScript-like bidding logic (most common)
- RULE_BASED: Declarative rules (restricted to allowlisted customers)

**Ownership:**
- Advertiser-owned: Algorithm is scoped to a single advertiser
- Partner-owned: Algorithm can be shared with multiple advertisers via sharedAdvertiserIds

**Important Notes:**
- Algorithm type is IMMUTABLE after creation
- Ownership (advertiserId/partnerId) is IMMUTABLE after creation
- Optionally upload initial script/rules during creation

**Example Use Cases:**
- Create a SCRIPT_BASED algorithm for custom CPM optimization
- Create a partner-level algorithm to share across advertisers`;

/**
 * Input schema for create custom bidding algorithm tool
 */
export const CreateCustomBiddingAlgorithmInputSchema = z
  .object({
    displayName: z
      .string()
      .optional()
      .describe("Algorithm display name (max 240 bytes UTF-8). Will be prompted if not provided."),
    algorithmType: z
      .enum(["SCRIPT_BASED", "RULE_BASED"])
      .describe(
        "Type of algorithm. SCRIPT_BASED is most common. RULE_BASED requires allowlisting."
      ),
    ownerType: z
      .enum(["advertiser", "partner"])
      .optional()
      .describe(
        "Whether algorithm is owned by an advertiser or partner. Will be prompted if not provided."
      ),
    ownerId: z
      .string()
      .optional()
      .describe(
        "The advertiserId or partnerId depending on ownerType. Will be prompted if not provided."
      ),
    sharedAdvertiserIds: z
      .array(z.string())
      .optional()
      .describe("For partner-owned algorithms: advertiser IDs to share access with"),
    initialScript: z
      .string()
      .optional()
      .describe("For SCRIPT_BASED: optional script content to upload immediately after creation"),
    initialRules: z
      .string()
      .optional()
      .describe("For RULE_BASED: optional rules content to upload immediately after creation"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` without eliciting missing fields or calling the DV360 API. Missing required fields (displayName, ownerType, ownerId) surface as validation errors. Nothing is created."
      ),
  })
  .describe("Parameters for creating a custom bidding algorithm");

/**
 * Output schema for create custom bidding algorithm tool
 */
export const CreateCustomBiddingAlgorithmOutputSchema = z
  .object({
    algorithm: z
      .object({
        customBiddingAlgorithmId: z.string(),
        displayName: z.string(),
        customBiddingAlgorithmType: z.string(),
        entityStatus: z.string(),
        advertiserId: z.string().optional(),
        partnerId: z.string().optional(),
        sharedAdvertiserIds: z.array(z.string()).optional(),
      })
      .optional()
      .describe("Created algorithm details (absent on a dry-run)"),
    scriptUpload: z
      .object({
        success: z.boolean(),
        scriptId: z.string().optional(),
        state: z.string().optional(),
        error: z.string().optional(),
      })
      .optional()
      .describe("Script upload result if initialScript was provided"),
    rulesUpload: z
      .object({
        success: z.boolean(),
        rulesId: z.string().optional(),
        state: z.string().optional(),
        error: z.string().optional(),
      })
      .optional()
      .describe("Rules upload result if initialRules was provided"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was created."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `custom_bidding_algorithm_created` + scalar audit summary). Present on a real create."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; a custom bidding algorithm is not a canonical entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (the algorithm was created, and the initial script or rules, if asked for, were created too), `refused` (with evidence: a check before any DV360 request, or a DV360 4xx rejection of the algorithm create in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the create, or an initial script or rules step that failed after the algorithm was created). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Create custom bidding algorithm result");

type CreateCustomBiddingAlgorithmInput = z.infer<typeof CreateCustomBiddingAlgorithmInputSchema>;
type CreateCustomBiddingAlgorithmOutput = z.infer<typeof CreateCustomBiddingAlgorithmOutputSchema>;

/**
 * Create custom bidding algorithm tool logic
 */
export async function createCustomBiddingAlgorithmLogic(
  input: CreateCustomBiddingAlgorithmInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<CreateCustomBiddingAlgorithmOutput> {
  // The write outcome (#422): a failure before the algorithm create request is a
  // refusal with evidence, a failure of that request is classified by what DV360
  // answered (services/dv360/write-outcome.ts); a dry run states none. The
  // initial script and rules steps report their own failures in the result, and
  // make the outcome unknown (the algorithm exists).
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runCreateCustomBiddingAlgorithm(input, context, sdkContext, markDispatched)
  );
}

async function runCreateCustomBiddingAlgorithm(
  input: CreateCustomBiddingAlgorithmInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<CreateCustomBiddingAlgorithmOutput> {
  // Effect-class write: a custom bidding algorithm is not a canonical entity, so
  // there is no before/after snapshot — the create is governed as an effect.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      timestamp: new Date().toISOString(),
      dryRun: buildAlgorithmEffectDryRun(input),
      dispatchedCapability,
    };
  }

  const { dv360Service } = resolveSessionServices(sdkContext);

  // Elicit display name if not provided
  const displayName = await ensureRequiredFieldValue({
    fieldName: "displayName",
    fieldLabel: "Algorithm Display Name",
    entityType: "custom bidding algorithm",
    operation: "create",
    sdkContext,
    currentValue: input.displayName,
  });

  // Elicit owner type if not provided
  let ownerType = input.ownerType;
  if (!ownerType) {
    const elicitedOwnerType = await ensureRequiredFieldValue({
      fieldName: "ownerType",
      fieldLabel: "Owner Type (advertiser or partner)",
      entityType: "custom bidding algorithm",
      operation: "create",
      sdkContext,
      currentValue: undefined,
    });
    ownerType = elicitedOwnerType as "advertiser" | "partner";
  }

  // Elicit owner ID if not provided
  const ownerIdLabel = ownerType === "advertiser" ? "Advertiser ID" : "Partner ID";
  const ownerId = await ensureRequiredFieldValue({
    fieldName: ownerType === "advertiser" ? "advertiserId" : "partnerId",
    fieldLabel: ownerIdLabel,
    entityType: "custom bidding algorithm",
    operation: "create",
    sdkContext,
    currentValue: input.ownerId,
  });

  // Build algorithm data
  const algorithmData: Record<string, unknown> = {
    displayName,
    customBiddingAlgorithmType: input.algorithmType,
    entityStatus: "ENTITY_STATUS_ACTIVE",
  };

  // Set owner
  if (ownerType === "advertiser") {
    algorithmData.advertiserId = ownerId;
  } else {
    algorithmData.partnerId = ownerId;
    if (input.sharedAdvertiserIds && input.sharedAdvertiserIds.length > 0) {
      algorithmData.sharedAdvertiserIds = input.sharedAdvertiserIds;
    }
  }

  // Create the algorithm using generic entity service. The owner travels in
  // the body (`CustomBiddingAlgorithm.advertiserId` / `.partnerId`), not the
  // path; it is passed as the ids too so the call draws its limiter token from
  // the owner's bucket (#236: with `{}` it drew none). customBiddingAlgorithm
  // has no `writeScopeInQuery`, so the ids add nothing to the request.
  const createdAlgorithm = (await dv360Service.createEntity(
    "customBiddingAlgorithm",
    ownerType === "advertiser" ? { advertiserId: ownerId } : { partnerId: ownerId },
    algorithmData,
    context,
    () => {
      markDispatched();
    }
  )) as Record<string, any>;

  const algorithmId = createdAlgorithm.customBiddingAlgorithmId;

  // Effect summary carries audit identity only — never the script/rules source.
  const effect: EffectResult = {
    effectKind: "custom_bidding_algorithm_created",
    summary: {
      algorithm_id: algorithmId,
      algorithm_type: input.algorithmType,
      owner_type: ownerType,
    },
  };

  const result: CreateCustomBiddingAlgorithmOutput = {
    algorithm: {
      customBiddingAlgorithmId: algorithmId,
      displayName: createdAlgorithm.displayName,
      customBiddingAlgorithmType: createdAlgorithm.customBiddingAlgorithmType,
      entityStatus: createdAlgorithm.entityStatus,
      advertiserId: createdAlgorithm.advertiserId,
      partnerId: createdAlgorithm.partnerId,
      sharedAdvertiserIds: createdAlgorithm.sharedAdvertiserIds,
    },
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
  };

  // Scope sub-resource calls to the algorithm's owner — DV360 requires this
  // query param on every scripts/rules endpoint.
  const scope = ownerType === "advertiser" ? { advertiserId: ownerId } : { partnerId: ownerId };

  // The algorithm create answered 2xx with the created algorithm (the service
  // validates it): confirmed when it carries its id.
  let writeOutcome =
    typeof algorithmId === "string" && algorithmId.length > 0
      ? writeOutcomeApplied()
      : writeOutcomeUnknown(
          "DV360 answered 2xx without a customBiddingAlgorithmId, so the create is not confirmed"
        );
  result.writeOutcome = writeOutcome;

  // Upload initial script if provided (for SCRIPT_BASED algorithms)
  if (input.initialScript && input.algorithmType === "SCRIPT_BASED") {
    try {
      // Step 1: Upload script file
      const uploadResult = await dv360Service.uploadCustomBiddingScript(
        algorithmId,
        input.initialScript,
        scope,
        context
      );

      // Step 2: Create script resource
      const script = await dv360Service.createCustomBiddingScript(
        algorithmId,
        uploadResult.resourceName,
        scope,
        context
      );

      result.scriptUpload = {
        success: true,
        scriptId: script.customBiddingScriptId,
        state: script.state,
      };
    } catch (error: any) {
      result.scriptUpload = {
        success: false,
        error: error.message || String(error),
      };
    }
  }

  // Upload initial rules if provided (for RULE_BASED algorithms)
  if (input.initialRules && input.algorithmType === "RULE_BASED") {
    try {
      // Step 1: Upload rules file
      const uploadResult = await dv360Service.uploadCustomBiddingRules(
        algorithmId,
        input.initialRules,
        scope,
        context
      );

      // Step 2: Create rules resource
      const rules = await dv360Service.createCustomBiddingRules(
        algorithmId,
        uploadResult.resourceName,
        scope,
        context
      );

      result.rulesUpload = {
        success: true,
        rulesId: rules.customBiddingAlgorithmRulesId,
        state: rules.state,
      };
    } catch (error: any) {
      result.rulesUpload = {
        success: false,
        error: error.message || String(error),
      };
    }
  }

  // A step after the algorithm create that did not complete leaves the write
  // half done: the algorithm exists, and a failed upload may still have landed.
  const failedStep = [
    result.scriptUpload && !result.scriptUpload.success ? "script" : undefined,
    result.rulesUpload && !result.rulesUpload.success ? "rules" : undefined,
  ].filter((step): step is string => step !== undefined);
  if (failedStep.length > 0 && writeOutcome.state === "applied") {
    writeOutcome = writeOutcomeUnknown(
      `The algorithm was created, but its initial ${failedStep.join(" and ")} did not complete: the upload may or may not have landed`
    );
    result.writeOutcome = writeOutcome;
  }

  return result;
}

/**
 * Symbolic effect dry-run for `dv360_create_custom_bidding_algorithm`. A
 * preview cannot elicit interactively, so the fields normally prompted for
 * (displayName, ownerType, ownerId) surface as validation errors when absent —
 * an honest "here's what's still required" signal. The projected effect is the
 * creation of the algorithm. Pure (no I/O); never includes the script/rules.
 */
function buildAlgorithmEffectDryRun(input: CreateCustomBiddingAlgorithmInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  if (!input.displayName)
    validationErrors.push({
      code: "MISSING_FIELD",
      message: "displayName is required (would be prompted on a real call)",
      field: "displayName",
    });
  if (!input.ownerType)
    validationErrors.push({
      code: "MISSING_FIELD",
      message: "ownerType is required (would be prompted on a real call)",
      field: "ownerType",
    });
  if (!input.ownerId)
    validationErrors.push({
      code: "MISSING_FIELD",
      message: "ownerId is required (would be prompted on a real call)",
      field: "ownerId",
    });

  const summary: EffectResult["summary"] = { algorithm_type: input.algorithmType };
  if (input.ownerType) summary.owner_type = input.ownerType;

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect: { effectKind: "custom_bidding_algorithm_created", summary },
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

/**
 * Format response for MCP client
 */
export function createCustomBiddingAlgorithmResponseFormatter(
  result: CreateCustomBiddingAlgorithmOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: creating a ${result.dryRun.expectedEffect?.summary.algorithm_type} custom bidding algorithm ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was created.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.algorithm) {
    return [{ type: "text" as const, text: `Timestamp: ${result.timestamp}` }];
  }
  let message = `Custom bidding algorithm created successfully!\n\n`;
  message += `**Algorithm Details:**\n`;
  message += `- ID: ${result.algorithm.customBiddingAlgorithmId}\n`;
  message += `- Name: ${result.algorithm.displayName}\n`;
  message += `- Type: ${result.algorithm.customBiddingAlgorithmType}\n`;
  message += `- Status: ${result.algorithm.entityStatus}\n`;

  if (result.algorithm.advertiserId) {
    message += `- Owner: Advertiser ${result.algorithm.advertiserId}\n`;
  } else if (result.algorithm.partnerId) {
    message += `- Owner: Partner ${result.algorithm.partnerId}\n`;
    if (result.algorithm.sharedAdvertiserIds?.length) {
      message += `- Shared with: ${result.algorithm.sharedAdvertiserIds.join(", ")}\n`;
    }
  }

  if (result.scriptUpload) {
    message += `\n**Script Upload:**\n`;
    if (result.scriptUpload.success) {
      message += `- Script ID: ${result.scriptUpload.scriptId}\n`;
      message += `- State: ${result.scriptUpload.state}\n`;
      if (result.scriptUpload.state === "PENDING") {
        message += `- Note: Script is being processed. Check back later for ACCEPTED/REJECTED status.\n`;
      }
    } else {
      message += `- Failed: ${result.scriptUpload.error}\n`;
    }
  }

  if (result.rulesUpload) {
    message += `\n**Rules Upload:**\n`;
    if (result.rulesUpload.success) {
      message += `- Rules ID: ${result.rulesUpload.rulesId}\n`;
      message += `- State: ${result.rulesUpload.state}\n`;
    } else {
      message += `- Failed: ${result.rulesUpload.error}\n`;
    }
  }

  message += `\nTimestamp: ${result.timestamp}`;

  return [
    {
      type: "text" as const,
      text: message,
    },
  ];
}

/**
 * Create Custom Bidding Algorithm Tool Definition
 */
export const createCustomBiddingAlgorithmTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: CreateCustomBiddingAlgorithmInputSchema,
  outputSchema: CreateCustomBiddingAlgorithmOutputSchema,
  inputExamples: [
    {
      label: "Create a script-based algorithm for an advertiser",
      input: {
        displayName: "Custom CPM Optimizer Q1 2025",
        algorithmType: "SCRIPT_BASED",
        ownerType: "advertiser",
        ownerId: "1234567",
        initialScript:
          "// Custom bidding script\nfunction bid(request) {\n  return request.floorPrice * 1.2;\n}",
      },
    },
    {
      label: "Create a partner-owned script-based algorithm shared with advertisers",
      input: {
        displayName: "Partner-Level Bid Optimizer",
        algorithmType: "SCRIPT_BASED",
        ownerType: "partner",
        ownerId: "9876543",
        sharedAdvertiserIds: ["1234567", "2345678"],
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
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "create_custom_bidding_algorithm",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["ownerId"],
      schemaVersion: 1,
      contractId: "dv360.create_custom_bidding_algorithm.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: createCustomBiddingAlgorithmLogic,
  responseFormatter: createCustomBiddingAlgorithmResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.algorithm", "$.scriptUpload", "$.rulesUpload", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
