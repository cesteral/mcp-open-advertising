// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { checkCustomBiddingAlgorithmType } from "../utils/dry-run.js";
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
  attachWriteFailureOutcome,
  writeOutcomeOf,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectDryRunResult,
  DispatchedCapability,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import { ensureRequiredFieldValue } from "../utils/elicitation.js";

const TOOL_NAME = "dv360_manage_custom_bidding_script";
const TOOL_TITLE = "Manage Custom Bidding Script";

const TOOL_DESCRIPTION = `Upload and manage scripts for SCRIPT_BASED custom bidding algorithms (Tier 2 workflow tool).

**Actions:**
- upload: Upload a new script version to the algorithm
- list: List all scripts for an algorithm
- get: Get details of a specific script
- getActive: Get the currently active script

**Required scope:** Pass \`advertiserId\` (algorithm is advertiser-owned) OR \`partnerId\` (algorithm is partner-owned). DV360 returns 403 'permission for partner 0' otherwise.

**Script States:**
- PENDING: Script is being processed by backend
- ACCEPTED: Script is ready for scoring impressions
- REJECTED: Script has errors (check errors field for details)

**Important Notes:**
- Only one script can be active at a time per algorithm
- New uploads automatically become active after ACCEPTED
- Scripts cannot be deleted, only replaced with new versions
- **Upload protocol:** \`upload\` performs DV360's two-step media flow internally — it reserves an upload location (\`GET :uploadScript\`), streams the script bytes to the media endpoint, then creates the script resource (\`scripts.create\`). Callers just pass \`scriptContent\`.`;

/**
 * Input schema for manage custom bidding script tool
 */
export const ManageCustomBiddingScriptInputSchema = z
  .object({
    customBiddingAlgorithmId: z
      .string()
      .optional()
      .describe("The algorithm ID. Will be prompted if not provided."),
    action: z
      .enum(["upload", "list", "get", "getActive"])
      .describe("Action to perform: upload, list, get, or getActive"),
    scriptContent: z.string().optional().describe("Script content (required for upload action)"),
    customBiddingScriptId: z.string().optional().describe("Script ID (required for get action)"),
    advertiserId: z
      .string()
      .optional()
      .describe(
        "Advertiser scope (required if the algorithm is advertiser-owned). " +
          "DV360 returns 403 'permission for partner 0' when neither this nor partnerId is supplied."
      ),
    partnerId: z
      .string()
      .optional()
      .describe("Partner scope (required if the algorithm is partner-owned). See advertiserId."),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` without eliciting missing fields or calling the DV360 API. Action-specific required fields surface as validation errors. Nothing is changed."
      ),
  })
  .describe("Parameters for managing custom bidding scripts");

/**
 * Output schema for manage custom bidding script tool
 */
export const ManageCustomBiddingScriptOutputSchema = z
  .object({
    action: z.string(),
    customBiddingAlgorithmId: z.string(),
    script: z
      .object({
        customBiddingScriptId: z.string(),
        createTime: z.string(),
        active: z.boolean(),
        state: z.string(),
        errors: z
          .array(
            z.object({
              errorCode: z.string(),
              line: z.string().optional(),
              column: z.string().optional(),
              errorMessage: z.string(),
            })
          )
          .optional(),
      })
      .optional()
      .describe("Script details (for upload, get, getActive)"),
    scripts: z
      .array(
        z.object({
          customBiddingScriptId: z.string(),
          createTime: z.string(),
          active: z.boolean(),
          state: z.string(),
        })
      )
      .optional()
      .describe("List of scripts (for list action)"),
    nextPageToken: z.string().optional(),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `custom_bidding_script_managed` + scalar audit summary incl. the action). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did. `upload` is two requests (the bytes, then the script resource): `applied` when the resource was created, `refused` (with evidence) when a check failed before anything was sent, or when DV360 definitively rejected either request with a 4xx in Google's error format (the bytes upload, or the script resource create after it: a rejection of the create means the resource does not exist, the uploaded bytes being only staged media), `unknown` for anything else: a timeout, a lost reply, a 5xx, or a 4xx that is not in Google's error format or does not settle whether the write applied (such as ABORTED). `list`, `get` and `getActive` send no write: `refused` with `pre_dispatch` evidence that says so. Present on every answer of a real call, error answers included; absent on a dry run."
      ),
  })
  .describe("Manage custom bidding script result");

type ManageCustomBiddingScriptInput = z.infer<typeof ManageCustomBiddingScriptInputSchema>;
type ManageCustomBiddingScriptOutput = z.infer<typeof ManageCustomBiddingScriptOutputSchema>;

/**
 * Manage custom bidding script tool logic
 */
export async function manageCustomBiddingScriptLogic(
  input: ManageCustomBiddingScriptInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ManageCustomBiddingScriptOutput> {
  // The write outcome (#422): only `upload` writes. A failure before the bytes
  // are sent is a refusal with evidence; a failure of the bytes upload is
  // classified by what DV360 answered (services/dv360/write-outcome.ts); a
  // failure of the later script-resource create is `unknown`, because the bytes
  // are already uploaded (it states that itself, `writeOutcomeOf`). The other
  // actions (list, get, getActive) send no write and state no outcome at all,
  // on success or on error, like a dry run. (An error from one still gets the
  // factory's fallback `unknown`: the shared handler cannot tell a read action.)
  let dispatched = false;
  try {
    return await runManageCustomBiddingScript(input, context, sdkContext, () => {
      dispatched = true;
    });
  } catch (error) {
    if (writeOutcomeOf(error)) throw error;
    if (input.action !== "upload") throw error;
    throw attachWriteFailureOutcome(error, { dispatched, upstream: dv360WriteOutcomeOptions });
  }
}

async function runManageCustomBiddingScript(
  input: ManageCustomBiddingScriptInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<ManageCustomBiddingScriptOutput> {
  // Effect-class write: custom bidding scripts are not a canonical entity.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      action: input.action,
      customBiddingAlgorithmId: input.customBiddingAlgorithmId ?? "",
      timestamp: new Date().toISOString(),
      dryRun: await buildScriptEffectDryRun(
        input,
        resolveSessionServices(sdkContext).dv360Service,
        context
      ),
      dispatchedCapability,
    };
  }

  const { dv360Service } = resolveSessionServices(sdkContext);

  // Elicit algorithm ID if not provided
  const algorithmId = await ensureRequiredFieldValue({
    fieldName: "customBiddingAlgorithmId",
    fieldLabel: "Custom Bidding Algorithm ID",
    entityType: "custom bidding script",
    operation: input.action,
    sdkContext,
    currentValue: input.customBiddingAlgorithmId,
  });

  // DV360's scripts sub-resources require the algorithm's owner scope as a
  // query param. Without it Google defaults to partner 0 and returns 403.
  if (!input.advertiserId && !input.partnerId) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "Either advertiserId or partnerId is required to scope script operations to the algorithm's owner."
    );
  }
  const scope = { advertiserId: input.advertiserId, partnerId: input.partnerId };

  const result: ManageCustomBiddingScriptOutput = {
    action: input.action,
    customBiddingAlgorithmId: algorithmId,
    timestamp: new Date().toISOString(),
    effect: {
      effectKind: "custom_bidding_script_managed",
      summary: { action: input.action, algorithm_id: algorithmId },
    },
    dispatchedCapability,
  };

  switch (input.action) {
    case "upload": {
      if (!input.scriptContent) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          "scriptContent is required for upload action"
        );
      }

      // Step 1: Upload script file
      const uploadResult = await dv360Service.uploadCustomBiddingScript(
        algorithmId,
        input.scriptContent,
        scope,
        context,
        markDispatched
      );

      // Step 2: Create script resource
      let script: Awaited<ReturnType<typeof dv360Service.createCustomBiddingScript>>;
      try {
        script = await dv360Service.createCustomBiddingScript(
          algorithmId,
          uploadResult.resourceName,
          scope,
          context
        );
      } catch (error) {
        // The script bytes are uploaded, but that is only staged media: the write
        // is the script resource. DV360's definitive 4xx rejection of this
        // request (Google's error format) shows the resource was not created, so
        // it is `refused`; a timeout, a lost reply, a 5xx or anything else is
        // `unknown` (the resource may exist).
        throw attachWriteFailureOutcome(error, {
          dispatched: true,
          upstream: dv360WriteOutcomeOptions,
        });
      }

      result.script = {
        customBiddingScriptId: script.customBiddingScriptId,
        createTime: script.createTime ?? "",
        active: script.active ?? false,
        state: script.state,
        errors: script.errors?.map((e) => ({
          errorCode: e.errorCode,
          line: e.line,
          column: e.column,
          errorMessage: e.errorMessage,
        })),
      };
      // The script resource was created: DV360 answered 2xx with it (its state,
      // PENDING until processed or REJECTED with errors, is in the result).
      result.writeOutcome = writeOutcomeApplied();
      break;
    }

    case "list": {
      const { scripts } = await dv360Service.listCustomBiddingScripts(
        algorithmId,
        undefined,
        undefined,
        scope,
        context
      );

      result.scripts = scripts.map((s) => ({
        customBiddingScriptId: s.customBiddingScriptId,
        createTime: s.createTime ?? "",
        active: s.active ?? false,
        state: s.state,
      }));
      break;
    }

    case "get": {
      const scriptId = await ensureRequiredFieldValue({
        fieldName: "customBiddingScriptId",
        fieldLabel: "Script ID",
        entityType: "custom bidding script",
        operation: "get",
        sdkContext,
        currentValue: input.customBiddingScriptId,
      });

      const script = await dv360Service.getCustomBiddingScript(
        algorithmId,
        scriptId,
        scope,
        context
      );

      result.script = {
        customBiddingScriptId: script.customBiddingScriptId,
        createTime: script.createTime ?? "",
        active: script.active ?? false,
        state: script.state,
        errors: script.errors?.map((e) => ({
          errorCode: e.errorCode,
          line: e.line,
          column: e.column,
          errorMessage: e.errorMessage,
        })),
      };
      break;
    }

    case "getActive": {
      const { scripts } = await dv360Service.listCustomBiddingScripts(
        algorithmId,
        undefined,
        undefined,
        scope,
        context
      );

      const activeScript = scripts.find((s) => s.active);

      if (activeScript) {
        result.script = {
          customBiddingScriptId: activeScript.customBiddingScriptId,
          createTime: activeScript.createTime ?? "",
          active: activeScript.active ?? false,
          state: activeScript.state,
          errors: activeScript.errors?.map((e) => ({
            errorCode: e.errorCode,
            line: e.line,
            column: e.column,
            errorMessage: e.errorMessage,
          })),
        };
      }
      break;
    }
  }

  return result;
}

/**
 * Symbolic effect dry-run for `dv360_manage_custom_bidding_script`. A preview
 * cannot elicit interactively, so action-specific required fields (algorithm id
 * always; scriptContent for upload; script id for get; owner scope) surface as
 * validation errors when absent. Reads the algorithm (one GET) to check its type; never includes scriptContent.
 */
async function buildScriptEffectDryRun(
  input: ManageCustomBiddingScriptInput,
  dv360Service: ReturnType<typeof resolveSessionServices>["dv360Service"],
  context: RequestContext
): Promise<EffectDryRunResult> {
  const errors = [] as { code: string; message: string; field?: string }[];
  if (!input.customBiddingAlgorithmId)
    errors.push({
      code: "MISSING_FIELD",
      message: "customBiddingAlgorithmId is required (would be prompted on a real call)",
      field: "customBiddingAlgorithmId",
    });
  if (!input.advertiserId && !input.partnerId)
    errors.push({
      code: "MISSING_SCOPE",
      message: "advertiserId or partnerId is required to scope the algorithm owner",
      field: "advertiserId",
    });
  if (input.action === "upload" && !input.scriptContent)
    errors.push({
      code: "MISSING_FIELD",
      message: "scriptContent is required for the upload action",
      field: "scriptContent",
    });
  if (input.action === "get" && !input.customBiddingScriptId)
    errors.push({
      code: "MISSING_FIELD",
      message: "customBiddingScriptId is required for the get action",
      field: "customBiddingScriptId",
    });

  // The algorithm must be of the type this tool works on; checked only once the
  // ids are there to read it with.
  if (errors.length === 0 && input.customBiddingAlgorithmId) {
    const mismatch = await checkCustomBiddingAlgorithmType(
      dv360Service,
      {
        customBiddingAlgorithmId: input.customBiddingAlgorithmId,
        advertiserId: input.advertiserId,
        partnerId: input.partnerId,
      },
      "SCRIPT_BASED",
      context
    );
    if (mismatch) errors.push(mismatch);
  }

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: errors.length === 0,
      validationErrors: errors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect: {
        effectKind: "custom_bidding_script_managed",
        summary: { action: input.action },
      },
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

/**
 * Format response for MCP client
 */
export function manageCustomBiddingScriptResponseFormatter(
  result: ManageCustomBiddingScriptOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: custom bidding script ${result.action} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was changed.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  let message = `**Action:** ${result.action}\n`;
  message += `**Algorithm ID:** ${result.customBiddingAlgorithmId}\n\n`;

  if (result.script) {
    message += `**Script Details:**\n`;
    message += `- Script ID: ${result.script.customBiddingScriptId}\n`;
    message += `- Created: ${result.script.createTime}\n`;
    message += `- Active: ${result.script.active ? "Yes" : "No"}\n`;
    message += `- State: ${result.script.state}\n`;

    if (result.script.state === "PENDING") {
      message += `\n> Script is being processed. Check back later for final status.\n`;
    } else if (result.script.state === "REJECTED" && result.script.errors?.length) {
      message += `\n**Errors:**\n`;
      for (const error of result.script.errors) {
        message += `- [${error.errorCode}] Line ${error.line || "?"}, Col ${error.column || "?"}: ${error.errorMessage}\n`;
      }
    }
  }

  if (result.scripts) {
    message += `**Scripts (${result.scripts.length}):**\n`;
    if (result.scripts.length === 0) {
      message += `No scripts found for this algorithm.\n`;
    } else {
      for (const script of result.scripts) {
        const activeMarker = script.active ? " [ACTIVE]" : "";
        message += `- ${script.customBiddingScriptId}${activeMarker}: ${script.state} (${script.createTime})\n`;
      }
    }
  }

  if (result.action === "getActive" && !result.script) {
    message += `No active script found for this algorithm.\n`;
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
 * Manage Custom Bidding Script Tool Definition
 */
export const manageCustomBiddingScriptTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ManageCustomBiddingScriptInputSchema,
  outputSchema: ManageCustomBiddingScriptOutputSchema,
  inputExamples: [
    {
      label: "Upload a new script to an algorithm",
      input: {
        customBiddingAlgorithmId: "1122334455",
        action: "upload",
        scriptContent:
          "// Custom bidding script v2\nfunction bid(request) {\n  const baseBid = request.floorPrice;\n  const multiplier = request.userList ? 1.5 : 1.0;\n  return baseBid * multiplier;\n}",
      },
    },
    {
      label: "List all scripts for an algorithm",
      input: {
        customBiddingAlgorithmId: "1122334455",
        action: "list",
      },
    },
    {
      label: "Get a specific script by ID",
      input: {
        customBiddingAlgorithmId: "1122334455",
        action: "get",
        customBiddingScriptId: "9988776655",
      },
    },
  ],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "manage_custom_bidding_script",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["customBiddingAlgorithmId", "advertiserId", "partnerId"],
      schemaVersion: 1,
      contractId: "dv360.manage_custom_bidding_script.v1",
      // States what the write did on every answer of a real call (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  logic: manageCustomBiddingScriptLogic,
  responseFormatter: manageCustomBiddingScriptResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.script", "$.scripts", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
