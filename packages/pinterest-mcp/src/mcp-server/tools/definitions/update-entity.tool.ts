// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { withPinterestWriteOutcome } from "../../../services/pinterest/write-outcome.js";
import { getEntityTypeEnum, type PinterestEntityType } from "../utils/entity-mapping.js";
import {
  runPinterestUpdateDryRun,
  resolvePinterestDispatchedCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import {
  capturePinterestSnapshot,
  resolvePinterestCurrency,
  snapshotFromPinterestEntity,
} from "../utils/capture-snapshot.js";
import {
  McpError,
  assertTerminalTransitionsConfirmed,
  findTerminalTransitions,
  terminalStatusValuesFor,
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
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralWriteToolAnnotations } from "@cesteral/shared";
import { pinterestPayloadConflicts } from "../utils/payload-targets.js";

const TOOL_NAME = "pinterest_update_entity";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Update Pinterest Ads Entity";
const TOOL_DESCRIPTION = `Update a Pinterest Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Campaigns, ad groups and ads are updated with Pinterest's batch PATCH as a one-item batch whose \`id\` is \`entityId\`; a creative (Pin) with \`PATCH /v5/pins/{pin_id}\`. Only the fields in \`data\` change.

**Gotchas:**
- \`status\` is an ordinary field here (ACTIVE, PAUSED, ARCHIVED, DRAFT, DELETED_DRAFT). \`pinterest_bulk_update_status\` sets it on many ids at once. No tool on this server un-archives an ARCHIVED entity.
- Money is integer micro-currency (50.00 = \`50000000\`) and times are integer Unix seconds, as on create.
- Only a draft can change a campaign's \`objective_type\`, an ad group's \`billable_event\` or an ad's \`pin_id\`.
- An ad group's targeting can be replaced with \`targeting_spec\` or edited with \`targeting_spec_operations\`.
- The ad account comes from \`adAccountId\`; do not put \`ad_account_id\` or \`id\` in \`data\`.`;

export const UpdateEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to update"),
    adAccountId: z.string().min(1).describe("Pinterest ad account ID"),
    entityId: z.string().min(1).describe("The entity ID to update"),
    data: z.record(z.string(), z.any()).describe("Fields to update as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the Pinterest API. The underlying entity is never modified."
      ),
  })
  .describe("Parameters for updating a Pinterest Ads entity");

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
      "Post-write canonical snapshot of the entity, normalized from the entity the Pinterest PATCH returns (re-read fallback). Undefined when the entity type is out of canonical scope or both reads fail."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to, derived from the `data` payload. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the update did: `applied` when Pinterest's answer carried the updated entity, `refused` (with evidence) when a check ran before any Pinterest request, otherwise `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity update result");

type UpdateEntityInput = z.infer<typeof UpdateEntityInputSchema>;
type UpdateEntityOutput = z.infer<typeof UpdateEntityOutputSchema>;

function targetConflicts(input: UpdateEntityInput) {
  return pinterestPayloadConflicts(input, input.data);
}

export async function updateEntityLogic(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateEntityOutput> {
  if (input.dry_run === true) return runUpdateEntity(input, context, sdkContext, () => 0);
  return withPinterestWriteOutcome((markDispatched) =>
    runUpdateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runUpdateEntity(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<UpdateEntityOutput> {
  const { pinterestService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  // The (operation, entityKind) this call resolves to — derived from the
  // `data` payload. Required on every governed response.
  const dispatchedCapability = resolvePinterestDispatchedCapability(input.entityType, input.data);

  if (input.dry_run === true) {
    const dryRun = await runPinterestUpdateDryRun(
      {
        entityType: input.entityType,
        adAccountId: input.adAccountId,
        entityId: input.entityId,
        data: input.data,
      },
      pinterestService,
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
      "`data` must contain at least one field to update a Pinterest entity."
    );
  }
  const updateValidationErrors = symbolicValidate(input.data);
  if (updateValidationErrors.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Invalid update payload: ${updateValidationErrors.map((e) => e.message).join("; ")}`
    );
  }

  // A terminal status (registry.json `terminalStatusValues`) is a one-way door:
  // confirm it as irreversible before the first write. An update that sets no
  // terminal value does not prompt.
  await assertTerminalTransitionsConfirmed({
    count: 1,
    entityLabel: input.entityType,
    terminalItems: findTerminalTransitions(TERMINAL_STATUS_VALUES, [
      { id: input.entityId, payload: input.data },
    ]),
    sdkContext,
  });

  // R4-U4: capture pre-state before mutating. Best-effort — out-of-scope
  // entity types and read failures leave `before` undefined.
  const before = await capturePinterestSnapshot(
    pinterestService,
    input.entityType,
    input.adAccountId,
    input.entityId,
    context
  );

  markDispatched();
  const updated = await pinterestService.updateEntity(
    input.entityType as PinterestEntityType,
    { adAccountId: input.adAccountId },
    input.entityId,
    input.data,
    context
  );

  // R4-U4: the Pinterest PATCH returns the updated entity — normalize it
  // directly, falling back to a re-read if the response shape is unexpected.
  let after = snapshotFromPinterestEntity(
    input.entityType,
    input.entityId,
    (updated as unknown as Record<string, unknown>) ?? {},
    await resolvePinterestCurrency(
      pinterestService,
      input.entityType,
      (updated as unknown as Record<string, unknown>) ?? {},
      input.adAccountId,
      context
    )
  );
  if (!after) {
    after = await capturePinterestSnapshot(
      pinterestService,
      input.entityType,
      input.adAccountId,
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
    writeOutcome: writeOutcomeApplied(),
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
      platform: "pinterest",
      contractPlatformSlug: "pinterest",
      contractToolSlug: "update_entity",
      // `pinterest_update_entity` is a multi-operation dispatcher: callers
      // change status, budget, name, schedule, etc. via the `data` payload,
      // so the contract advertises every canonical op it can express.
      operation: ["update_budget", "pause", "resume", "update_status", "update"],
      // Governed scope is campaign, ad_group (adGroup) and ad — the entities
      // carrying a canonical status/budget snapshot. creative (Pin) has no
      // canonical entity kind and is intentionally out of scope.
      entityKinds: ["campaign", "ad_group", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "pinterest_get_entity",
        argMap: { entityType: "entityType", adAccountId: "adAccountId", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "pinterest.update_entity.v1",
      // States what the write did on every answer of a real write (#422, #444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // R4-U4: `dry_run` is symbolic apply — Pinterest exposes no native
      // validate / preview / draft mode. Validation runs symbolic business
      // rules; expected post-state is the read-partner snapshot shallow-merged
      // with the patch. `before` / `after` are captured pre-write and from the
      // entity the PATCH returns.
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
          daily_spend_cap: 20000000,
        },
      },
    },
    {
      label: "Update ad group budget",
      input: {
        entityType: "adGroup",
        adAccountId: "1234567890",
        entityId: "1700123456789",
        data: {
          budget_in_micro_currency: 10000000,
        },
      },
    },
  ],
  logic: updateEntityLogic,
  responseFormatter: updateEntityResponseFormatter,
  // The dry run reads the current entity, so its expected post-state carries platform text. The text names only the entity type and ID.
  untrustedContent: {
    structuredPaths: ["$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
