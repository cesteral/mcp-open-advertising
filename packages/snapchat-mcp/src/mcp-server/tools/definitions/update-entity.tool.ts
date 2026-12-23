// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type SnapchatEntityType } from "../utils/entity-mapping.js";
import {
  runSnapchatUpdateDryRun,
  resolveSnapchatDispatchedCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import {
  captureSnapchotSnapshot,
  resolveSnapchatCurrency,
  snapshotFromSnapchatEntity,
} from "../utils/capture-snapshot.js";
import {
  McpError,
  JsonRpcErrorCode,
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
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
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralWriteToolAnnotations } from "@cesteral/shared";
import { snapchatPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "snapchat_update_entity";
const TOOL_TITLE = "Update Snapchat Ads Entity";
const TOOL_DESCRIPTION = `Update a Snapchat Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Snapchat requires full-object PUT updates on the parent-scoped collection route.
This tool fetches the current entity, merges your changes, and sends the full payload.

**Gotchas:**
- Use \`snapchat_bulk_update_status\` for status-only changes
- \`campaignId\` is required for adGroup updates
- \`adSquadId\` is required for ad updates`;

export const UpdateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to update"),
    adAccountId: z.string().min(1).describe("Snapchat Advertiser ID"),
    campaignId: z.string().optional().describe("Campaign ID required when entityType is 'adGroup'"),
    adSquadId: z.string().optional().describe("Ad Squad ID required when entityType is 'ad'"),
    entityId: z.string().min(1).describe("The entity ID to update"),
    data: z.record(z.string(), z.any()).describe("Fields to update as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the Snapchat API. The underlying entity is never modified."
      ),
  })
  .superRefine((data, ctx) => {
    if (data.entityType === "adGroup" && !data.campaignId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["campaignId"],
        message: "campaignId is required for adGroup updates",
      });
    }
    if (data.entityType === "ad" && !data.adSquadId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["adSquadId"],
        message: "adSquadId is required for ad updates",
      });
    }
  })
  .describe("Parameters for updating a Snapchat Ads entity");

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
      "Post-write canonical snapshot of the entity, normalized from the entity the Snapchat PUT returns (re-read fallback). Undefined when the entity type is out of canonical scope or both reads fail."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to, derived from the `data` payload. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (Snapchat confirmed the sub-request: SUCCESS with the entity), `refused` (with evidence: a check before any Snapchat write request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is Snapchat's `request_id` when it sent one."
      ),
  })
  .describe("Entity update result");

type UpdateEntityInput = z.infer<typeof UpdateEntityInputSchema>;
type UpdateEntityOutput = z.infer<typeof UpdateEntityOutputSchema>;

function targetConflicts(input: UpdateEntityInput) {
  return snapchatPayloadConflicts(input, input.data);
}

/**
 * The write outcome (#422, #444): a failure before the PUT's call starts is a
 * refusal with evidence, a failure from there on is `unknown` (no 4xx is a
 * definitive rejection, see docs/write-outcome.md), and a confirmed update is
 * `applied`. The factory carries the attached outcome onto the error answer.
 */
export async function updateEntityLogic(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateEntityOutput> {
  return withSnapchatWriteOutcome((markDispatched) =>
    runUpdateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runUpdateEntity(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<UpdateEntityOutput> {
  const { snapchatService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  // The (operation, entityKind) this call resolves to — derived from the
  // `data` payload. Required on every governed response.
  const dispatchedCapability = resolveSnapchatDispatchedCapability(input.entityType, input.data);

  if (input.dry_run === true) {
    const dryRun = await runSnapchatUpdateDryRun(
      { entityType: input.entityType, entityId: input.entityId, data: input.data },
      snapchatService,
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

  assertNoTargetConflicts(targetConflicts(input));

  // Fail fast on an empty or invalid update payload before hitting the API,
  // applying the same symbolic validation the dry-run path uses (finding M3) so
  // a payload the tool reports "would FAIL" under dry-run can't execute for real.
  if (Object.keys(input.data).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "`data` must contain at least one field to update a Snapchat entity."
    );
  }
  const updateValidationErrors = symbolicValidate(input.data);
  if (updateValidationErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid update payload: ${updateValidationErrors.map((e) => e.message).join("; ")}`
    );
  }

  // R4-U3: capture pre-state before mutating. Best-effort — out-of-scope
  // entity types and read failures leave `before` undefined.
  const before = await captureSnapchotSnapshot(
    snapchatService,
    input.entityType,
    input.entityId,
    context
  );

  // The service's leading rate-limiter take, its reads and the PUT all follow.
  markDispatched();
  const updated = await snapchatService.updateEntity(
    input.entityType as SnapchatEntityType,
    input.entityId,
    {
      adAccountId: input.adAccountId,
      ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      ...(input.adSquadId ? { adSquadId: input.adSquadId } : {}),
    },
    input.data,
    context
  );
  // The service throws on a sub-request Snapchat did not confirm, so an entity
  // here is a confirmed update.
  const writeOutcome = writeOutcomeApplied(confirmedWriteRequestId(updated));

  // R4-U3: the Snapchat PUT returns the updated entity — normalize it
  // directly, falling back to a re-read if the response shape is unexpected.
  let after = snapshotFromSnapchatEntity(
    input.entityType,
    input.entityId,
    (updated as unknown as Record<string, unknown>) ?? {},
    await resolveSnapchatCurrency(
      snapchatService,
      input.entityType,
      (updated as unknown as Record<string, unknown>) ?? {},
      context
    )
  );
  if (!after) {
    after = await captureSnapchotSnapshot(
      snapchatService,
      input.entityType,
      input.entityId,
      context
    );
  }

  return {
    entityId: input.entityId,
    entityType: input.entityType,
    updated: true,
    timestamp: new Date().toISOString(),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    dispatchedCapability,
    writeOutcome,
  };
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
      text: `${result.entityType} ${result.entityId} updated successfully\n\nTimestamp: ${result.timestamp}`,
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
      platform: "snapchat",
      contractPlatformSlug: "snapchat",
      contractToolSlug: "update_entity",
      // `snapchat_update_entity` is a multi-operation dispatcher: callers
      // change status, budget, name, schedule, etc. via the `data` payload,
      // so the contract advertises every canonical op it can express.
      operation: ["update_budget", "pause", "resume", "update_status", "update"],
      // Governed scope is campaign, ad_group (Snapchat "ad squad"), and ad —
      // the entities carrying a canonical status snapshot. creative has no
      // canonical entity kind and is intentionally out of scope.
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "snapchat_get_entity",
        argMap: { entityType: "entityType", adAccountId: "adAccountId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "snapchat.update_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // R4-U3: `dry_run` is symbolic apply — Snapchat exposes no native
      // validate / preview / draft mode. Validation runs symbolic business
      // rules; expected post-state is the read-partner snapshot shallow-merged
      // with the patch. `before` / `after` are captured pre-write and from the
      // entity the PUT returns.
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
        adAccountId: "1234567890",
        entityId: "1800123456789",
        data: {
          name: "Updated Campaign Name",
          daily_budget_micro: 200000000,
        },
      },
    },
    {
      label: "Update ad group bid",
      input: {
        entityType: "adGroup",
        adAccountId: "1234567890",
        campaignId: "1800123400000",
        entityId: "1700123456789",
        data: {
          bid_micro: 1500000,
          status: "PAUSED",
        },
      },
    },
  ],
  logic: updateEntityLogic,
  responseFormatter: updateEntityResponseFormatter,
  // Formatter prints only ids, statuses and symbolic validation messages over caller input.
  untrustedContent: {
    structuredPaths: ["$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
