// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import {
  targetConflictsOf,
  Cm360ProfileIdSchema,
  cm360EntityIdSchema,
} from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
import {
  runCm360UpdateDryRun,
  resolveCm360DispatchedCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import { captureCm360Snapshot, snapshotFromCm360Entity } from "../utils/capture-snapshot.js";
import {
  McpError,
  assertTerminalTransitionsConfirmed,
  findTerminalTransitions,
  terminalStatusValuesFor,
  JsonRpcErrorCode,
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
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralWriteToolAnnotations } from "@cesteral/shared";

const TOOL_NAME = "cm360_update_entity";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Update CM360 Entity";
const TOOL_DESCRIPTION = `Update a Campaign Manager 360 entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Partial update (CM360 PATCH semantics) — send only the fields you want to change in \`data\`; every field you omit keeps its current value. Nested objects are merged; arrays are replaced whole. The entity is identified by \`entityId\`.`;

export const UpdateEntityInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to update"),
    entityId: cm360EntityIdSchema("The entity ID to update"),
    data: z
      .record(z.string(), z.any())
      .describe(
        "Fields to change (CM360 PATCH semantics — omitted fields are preserved; nested objects merge, arrays replace)"
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the CM360 API. The underlying entity is never modified."
      ),
  })
  .describe("Parameters for updating a CM360 entity");

export const UpdateEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Updated entity data"),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The mutation was NOT applied."
    ),
    before: NormalizedEntitySnapshotSchema.optional().describe(
      "Pre-write canonical snapshot of the entity, captured at the start of the handler. Populated when the entity type is in canonical scope (campaign, ad) and the read partner returns the entity. Undefined for out-of-scope types or when the pre-read fails."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-write canonical snapshot of the entity, normalized from the entity the CM360 PATCH returns (re-read fallback). Undefined when the entity type is out of canonical scope or both reads fail."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to, derived from the `data` payload. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (CM360 answered 2xx with the updated entity, which carries its `id`), `refused` (a check before any CM360 request, or a 4xx whose CM360 error reason the vendor documents as a failed request, see docs/write-outcome.md) or `unknown` (a timeout, a lost reply, any other 4xx, a 5xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Entity update result");

type UpdateEntityInput = z.infer<typeof UpdateEntityInputSchema>;
type UpdateEntityOutput = z.infer<typeof UpdateEntityOutputSchema>;

export async function updateEntityLogic(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateEntityOutput> {
  // The write outcome (#422): a failure before the PATCH request (validation,
  // an unconfirmed irreversible change, the before-snapshot read) is a refusal
  // with evidence; a failure of the request is `unknown` (no grounded
  // definitive-rejection set, see services/cm360/write-outcome.ts); a dry run
  // states none.
  if (input.dry_run === true) return runUpdateEntity(input, context, sdkContext, () => {});
  return withWriteFailureOutcome(cm360WriteOutcomeOptions, (markDispatched) =>
    runUpdateEntity(input, context, sdkContext, markDispatched)
  );
}

async function runUpdateEntity(
  input: UpdateEntityInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => void
): Promise<UpdateEntityOutput> {
  const { cm360Service } = resolveSessionServices(sdkContext);

  // The (operation, entityKind) this call resolves to — derived from the
  // `data` payload. Required on every governed response.
  const dispatchedCapability = resolveCm360DispatchedCapability(input.entityType, input.data);

  if (input.dry_run === true) {
    const dryRun = await runCm360UpdateDryRun(
      {
        entityType: input.entityType,
        profileId: input.profileId,
        entityId: input.entityId,
        data: input.data,
      },
      cm360Service,
      context
    );
    return {
      entity: {},
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflictsOf(input, input.data)),
      dispatchedCapability,
    };
  }

  assertNoTargetConflicts(targetConflictsOf(input, input.data));

  // Fail fast on an empty or invalid update payload before hitting the API,
  // applying the same symbolic validation the dry-run path uses (finding M3) so
  // a payload the tool reports "would FAIL" under dry-run can't execute for real.
  if (Object.keys(input.data).length === 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "`data` must contain at least one field to update a CM360 entity."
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

  // R4-U2: capture pre-state before mutating. Best-effort — out-of-scope
  // entity types and read failures leave `before` undefined.
  const before = await captureCm360Snapshot(
    cm360Service,
    input.entityType,
    input.profileId,
    input.entityId,
    context
  );

  // PATCH ?id= — only the fields in `data` change, matching the dry-run's
  // symbolic apply (`mergeCm360Patch`). A PUT here would replace the entity
  // with the partial object.
  const entity = await cm360Service.patchEntity(
    input.entityType as CM360EntityType,
    input.profileId,
    input.entityId,
    input.data,
    context,
    () => {
      markDispatched();
    }
  );

  // R4-U2: the CM360 PATCH returns the updated entity — normalize it directly,
  // falling back to a re-read if the response shape is unexpected.
  let after = snapshotFromCm360Entity(
    input.entityType,
    input.entityId,
    (entity as unknown as Record<string, unknown>) ?? {},
    input.profileId
  );
  if (!after) {
    after = await captureCm360Snapshot(
      cm360Service,
      input.entityType,
      input.profileId,
      input.entityId,
      context
    );
  }

  return {
    entity: entity as unknown as Record<string, any>,
    timestamp: new Date().toISOString(),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    dispatchedCapability,
    // CM360 answers a PATCH with the updated resource, which carries its id.
    // Any other 2xx body does not confirm the update.
    writeOutcome: hasEntityId(entity)
      ? writeOutcomeApplied()
      : writeOutcomeUnknown(
          "CM360 answered 2xx without the updated entity's id, so the update is not confirmed"
        ),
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
      text: `Entity updated successfully\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "update_entity",
      // `cm360_update_entity` is a multi-operation dispatcher: callers change
      // status, name, schedule, etc. via the `data` payload, so the contract
      // advertises every canonical op it can express.
      operation: ["update_budget", "pause", "resume", "update_status", "update"],
      // Governed scope is campaign + ad — the CM360 entities carrying a
      // canonical status. placement is intentionally out of scope (a
      // governance taxonomy decision is pending); advertiser / creative have
      // no canonical entity kind and are also out of scope.
      entityKinds: ["campaign", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "cm360_get_entity",
        argMap: { profileId: "profileId", entityType: "entityType", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "cm360.update_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // R4-U2: `dry_run` is symbolic apply — CM360 exposes no native validate
      // / preview / draft mode. Validation runs symbolic business rules;
      // expected post-state is the read-partner snapshot merged with the patch
      // under the same PATCH semantics the write uses. `before` / `after` are
      // captured pre-write and from the entity the PATCH returns.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      // Contract promises the governance admission layer requires.
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Update a campaign name",
      input: {
        profileId: "123456",
        entityType: "campaign",
        entityId: "789012",
        data: {
          name: "Q1 2026 Brand Campaign - Updated",
        },
      },
    },
    {
      label: "Pause an ad",
      input: {
        profileId: "123456",
        entityType: "ad",
        entityId: "345678",
        data: {
          active: false,
        },
      },
    },
  ],
  logic: updateEntityLogic,
  responseFormatter: updateEntityResponseFormatter,
  // The dry run reads the current entity (read partner) and merges the patch, so its expected post-state carries platform text.
  untrustedContent: {
    structuredPaths: ["$.entity", "$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
