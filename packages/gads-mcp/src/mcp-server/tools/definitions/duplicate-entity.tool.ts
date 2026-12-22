// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  entityTargetConflicts,
  assertMutateOpSupported,
  getDuplicateEntityTypeEnum,
  type GAdsEntityType,
} from "../utils/entity-mapping.js";
import { runGAdsDuplicateDryRun, resolveGAdsDuplicateCapability } from "../utils/dry-run.js";
import { captureGAdsSnapshot } from "../utils/capture-snapshot.js";
import { buildGAdsDuplicateCopy, planDuplicateBudget } from "../utils/duplicate-copy.js";
import {
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  createLogger,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  gadsRequestId,
  gadsWriteOutcomeOptions,
  googleAdsMutateAnswerOutcome,
  mutateAnswerOutcome,
  resourceNameOfMutateResult,
} from "../../../services/gads/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  NormalizedEntitySnapshot,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const logger = createLogger("gads-duplicate-entity");

const TOOL_NAME = "gads_duplicate_entity";

const TOOL_TITLE = "Duplicate Google Ads Entity";
const TOOL_DESCRIPTION = `Duplicate a Google Ads entity (copy it).

**Supported entity types:** ${getDuplicateEntityTypeEnum().join(", ")}

Creates a copy of the entity (clone via read + create — Google Ads has no native copy op).
Reads the source with GAQL, strips the server-assigned id/resourceName, and creates a new
entity via the :mutate endpoint. Use \`options\` (e.g. \`{ "name": "Copy of …" }\`) to rename or
re-state the copy; a \`null\` value removes a field.

**Budget:** an explicitly shared source budget is reused. Otherwise (Google lets only a shared
budget serve more than one campaign) the copy gets its own new budget with the source's amount,
created together with the copy in one atomic request. \`options.campaignBudget\` (a budget
resource name) overrides both.

**The copy is always created \`PAUSED\`**, whatever the source's status, so it cannot spend
until you enable it with \`gads_update_entity\` or \`gads_bulk_update_status\`. A \`status\` in
\`options\` is ignored.

**Bidding** is copied: the source's portfolio \`biddingStrategy\`, or its standard scheme with
its parameters (e.g. \`targetCpa.targetCpaMicros\`). A bidding scheme in \`options\` replaces it.
Strategy types that cannot be copied faithfully (e.g. TARGET_CPM, FIXED_CPM) are refused.

**Dates:** a source \`startDateTime\` that may already have passed is omitted (Google applies
its default start). A source \`endDateTime\` that may already have passed is refused unless
\`options.endDateTime\` sets a future end, or \`null\` to run indefinitely. Every change made
to the source's values is listed in \`copyAdjustments\`.`;

/**
 * Extract the new campaign's numeric ID from the create answer: a
 * `campaigns:mutate` answer's `results[0]`, or the `campaignResult` of a
 * `googleAds:mutate` answer's `mutateOperationResponses` (the budget's result
 * comes first).
 */
function extractNewId(result: unknown): string {
  const answer = result as {
    results?: unknown[];
    mutateOperationResponses?: Array<{ campaignResult?: unknown }>;
  };
  const resourceName = Array.isArray(answer?.mutateOperationResponses)
    ? resourceNameOfMutateResult(
        answer.mutateOperationResponses.find((r) => r?.campaignResult !== undefined)?.campaignResult
      )
    : resourceNameOfMutateResult(answer?.results?.[0]);
  if (typeof resourceName !== "string") return "";
  const tail = resourceName.split("/").pop() ?? "";
  // Composite IDs (e.g. adGroupId~adId) — take the last segment.
  return tail.split("~").pop() ?? "";
}

export const DuplicateEntityInputSchema = z
  .object({
    entityType: z.enum(getDuplicateEntityTypeEnum()).describe("Type of entity to duplicate"),
    customerId: CustomerIdSchema,
    entityId: z.string().min(1).describe("ID of the entity to duplicate"),
    options: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "Optional copy overrides (e.g., a new name, a future endDateTime, or a bidding scheme). A null value removes the field. A status here is ignored: the copy is always PAUSED."
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the duplication with Google Ads' native validateOnly mutate and returns a DryRunResult under `dryRun` (expected post-state = the would-be-created copy, with `status` forced to `PAUSED`) without creating anything. No copy is created."
      ),
  })
  .describe("Parameters for duplicating a Google Ads entity");

export const DuplicateEntityOutputSchema = z
  .object({
    result: z.record(z.string(), z.any()).describe("Mutate response for the created copy"),
    sourceEntityId: z.string(),
    entityType: z.string(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No copy was created."
    ),
    copyAdjustments: z
      .array(z.string())
      .optional()
      .describe(
        "Changes made to the source's values in the copy (e.g. a past startDateTime omitted). Absent when none."
      ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-duplicate canonical snapshot of the created copy (in-scope kind: campaign), re-read by the new ID. Duplicate has no `before`."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to. Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (Google Ads confirmed it with a resource name), `refused` (with evidence: a check that ran before any Google Ads request, or a 4xx in Google Ads' own error format whose status Google documents as rejecting the whole request, see docs/write-outcome.md) or `unknown` (a timeout, a lost reply, a 5xx, any other 4xx, or a 2xx that does not confirm the write; treat as possibly applied). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is Google's request id when it gave one."
      ),
  })
  .describe("Entity duplication result");

type DuplicateEntityInput = z.infer<typeof DuplicateEntityInputSchema>;
type DuplicateEntityOutput = z.infer<typeof DuplicateEntityOutputSchema>;

export async function duplicateEntityLogic(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<DuplicateEntityOutput> {
  // A dry run writes nothing and states no outcome. A real run: the source read
  // and the copy build are checks before the create request (a refusal with
  // evidence); the :mutate answer decides the rest (#444).
  if (input.dry_run === true) return runDuplicateEntity(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(gadsWriteOutcomeOptions, async (markDispatched) => {
    assertNoTargetConflicts(entityTargetConflicts(input, input.options, "options"));
    return runDuplicateEntity(input, context, sdkContext, markDispatched);
  });
}

async function runDuplicateEntity(
  input: DuplicateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<DuplicateEntityOutput> {
  const { gadsService } = resolveSessionServices(sdkContext);
  const dispatchedCapability = resolveGAdsDuplicateCapability(input.entityType);

  // Read the source and project it to a mutate-create payload.
  // Only `campaign` is duplicable (the input enum is restricted to it).
  const row = (await gadsService.getCampaignForDuplicate(
    input.customerId,
    input.entityId,
    context
  )) as Record<string, unknown>;
  const { payload, ignoredStatus, adjustments } = buildGAdsDuplicateCopy(
    input.entityType,
    row,
    input.options
  );
  // The source's budget is reused only when it is explicitly shared; otherwise
  // the copy is created with a new budget of the same amount, atomically.
  const budgetPlan = planDuplicateBudget(row, payload, input.options);
  if (budgetPlan.kind === "new") adjustments.push(budgetPlan.adjustment);
  const newBudget = budgetPlan.kind === "new" ? budgetPlan.budget : undefined;
  const copyAdjustments = adjustments.length > 0 ? { copyAdjustments: adjustments } : {};
  if (ignoredStatus !== undefined) {
    logger.warn(
      { entityType: input.entityType, requestedStatus: ignoredStatus },
      "Ignoring status override on duplicate; copies are always created PAUSED"
    );
  }
  if (Object.keys(payload).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `${input.entityType} ${input.entityId} has no duplicable fields`
    );
  }

  if (input.dry_run === true) {
    const dryRun = await runGAdsDuplicateDryRun(
      {
        entityType: input.entityType,
        customerId: input.customerId,
        data: payload,
        ...(newBudget ? { newBudget } : {}),
      },
      gadsService,
      context
    );
    return {
      result: {},
      sourceEntityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, entityTargetConflicts(input, input.options, "options")),
      ...copyAdjustments,
      dispatchedCapability,
    };
  }

  assertMutateOpSupported(input.entityType as GAdsEntityType, "create");

  const since = markDispatched();
  // A new budget and the campaign go in one atomic googleAds:mutate (sent
  // without partialFailure), so a refused campaign create leaves no budget
  // behind and the answer applies both or neither.
  const result = (
    newBudget
      ? await gadsService.createCampaignWithNewBudget(input.customerId, newBudget, payload, context)
      : await gadsService.createEntity(
          input.entityType as GAdsEntityType,
          input.customerId,
          payload,
          context
        )
  ) as Record<string, unknown>;
  const writeOutcome = newBudget
    ? googleAdsMutateAnswerOutcome(result, 2, gadsRequestId(since))
    : mutateAnswerOutcome(result, 1, gadsRequestId(since));

  // Re-read the created copy by its new ID for the canonical `after` snapshot.
  // Duplicate has no `before`. Best-effort: undefined on read failure.
  const newId = extractNewId(result);
  const after: NormalizedEntitySnapshot | undefined = newId
    ? await captureGAdsSnapshot(gadsService, input.entityType, input.customerId, newId, context)
    : undefined;

  return {
    result,
    sourceEntityId: input.entityId,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...copyAdjustments,
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome,
  };
}

function formatAdjustments(adjustments?: string[]): string {
  return adjustments && adjustments.length > 0
    ? `\nCopy adjustments:\n${adjustments.map((a) => `  - ${a}`).join("\n")}`
    : "";
}

export function duplicateEntityResponseFormatter(result: DuplicateEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: duplicating ${result.entityType} ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). No copy was created.` +
          (errs ? `\n${errs}` : "") +
          formatAdjustments(result.copyAdjustments) +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `${result.entityType} ${result.sourceEntityId} duplicated successfully (created PAUSED)${formatAdjustments(result.copyAdjustments)}\nResult:\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const duplicateEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: DuplicateEntityInputSchema,
  outputSchema: DuplicateEntityOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "duplicate_entity",
      operation: ["duplicate"],
      // Only `campaign` supports duplication on Google Ads (its curated SELECT
      // fields are all writable-on-create); the input enum already restricts to it.
      entityKinds: ["campaign"],
      entityIdArgs: ["customerId", "entityId"],
      readPartner: {
        toolName: "gads_get_entity",
        argMap: { entityType: "entityType", customerId: "customerId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "google_ads.duplicate_entity.v1",
      // `dry_run` = native validateOnly + symbolic post-state projection. `after`
      // is re-read by the new ID on execute (duplicate has no `before`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Duplicate a campaign",
      input: {
        entityType: "campaign",
        customerId: "1234567890",
        entityId: "9876543",
      },
    },
    {
      label: "Duplicate a campaign with a new name",
      input: {
        entityType: "campaign",
        customerId: "1234567890",
        entityId: "9876543",
        options: { name: "Copy of Summer Campaign" },
      },
    },
  ],
  logic: duplicateEntityLogic,
  responseFormatter: duplicateEntityResponseFormatter,
  // The dry run reads the source entity and validationErrors carry Google's raw validateOnly error body, printed in the dry-run text.
  untrustedContent: {
    structuredPaths: ["$.result", "$.dryRun", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
