// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum } from "../utils/entity-mapping.js";
import {
  runMetaUpdateDryRun,
  resolveMetaDispatchedCapability,
  symbolicValidate,
} from "../utils/dry-run.js";
import { captureMetaSnapshot } from "../utils/capture-snapshot.js";
import {
  attachMetaWarnings,
  formatMetaWarnings,
  metaUpdateWarnings,
  metaWarningsOf,
  type MetaWarning,
} from "../utils/targeting-warnings.js";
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
  attachWriteFailureOutcome,
  recordedUpstreamTraceId,
  markUpstreamRecords,
  sanitizeOperationId,
  type UpstreamWriteErrorOptions,
  formatPreviewMessage,
} from "@cesteral/shared";
import { isMetaDefinitiveRejectionCode } from "../../../services/meta/meta-graph-api-client.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "meta_update_entity";
/** This platform's one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Update Meta Ads Entity";

/**
 * How a failed Graph write reads for the write outcome (#422).
 *
 * - Only a Graph error object with a code in the documented definitive set
 *   (`isMetaDefinitiveRejectionCode`, the same set the client's retry guard
 *   uses) is a refusal. A 4xx with anything else in it is unknown: a proxy's
 *   plain-text 400, a generic code (1, 2), a code Meta documents as possible
 *   downtime (341), or one the set does not list.
 * - The Graph `fbtrace_id` of an error, or the `x-fb-trace-id` header of the
 *   write's own answer, is the operation id.
 */
function metaWriteOutcomeOptions(sinceRecord: number): UpstreamWriteErrorOptions {
  return {
    definitiveRejection: (data) =>
      typeof data.metaCode === "number" && isMetaDefinitiveRejectionCode(data.metaCode),
    platformCode: (data) => (typeof data.metaCode === "number" ? data.metaCode : undefined),
    operationId: (data) => (typeof data.fbtraceId === "string" ? data.fbtraceId : undefined),
    operationIdHeader: "x-fb-trace-id",
    sinceRecord,
  };
}
const TOOL_DESCRIPTION = `Update an existing Meta Ads entity.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Uses POST /{entityId} with PATCH semantics — only provided fields are updated.

**Gotchas:**
- Returns \`{ success: true }\` on success, NOT the full entity. Use meta_get_entity to fetch updated state.
- \`targeting\` replaces entirely (no merge with existing targeting).
- Budget values are in cents (1000 = $10 USD).
- Budget changes limited to ~4/hour per ad set.
- Writes are rate-limited at 3x read cost.`;

export const UpdateEntityInputSchema = z
  .object({
    entityType: z
      .enum(getEntityTypeEnum())
      .optional()
      .describe(
        "Type of entity to update (optional — for informational purposes only, not used in API call)"
      ),
    entityId: z.string().min(1).describe("The entity ID to update"),
    data: z.record(z.string(), z.any()).describe("Fields to update as key-value pairs"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the Meta Graph API. The underlying entity is never mutated."
      ),
  })
  .describe("Parameters for updating a Meta Ads entity");

export const UpdateEntityOutputSchema = z
  .object({
    success: z.boolean(),
    entityId: z.string(),
    entityType: z.string().optional(),
    timestamp: z.string().datetime(),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The mutation was NOT applied."
    ),
    before: NormalizedEntitySnapshotSchema.optional().describe(
      "Pre-write canonical snapshot of the entity, captured at the start of the handler. Populated when the entity type is in canonical scope (campaign, ad_set, ad) and the read partner returns the entity. Undefined for out-of-scope types or when the pre-read fails."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-write canonical snapshot of the entity. Captured by re-reading after the write because Meta's update endpoint returns only `{ success: true }`. Undefined when the post-read fails or the entity type is out of canonical scope."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to, derived from the `data` payload. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied`, `refused` (with evidence: a check before any Graph request, or a Graph 4xx rejection) or `unknown` (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is the Graph trace id when Meta gave one."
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
  const { metaService } = resolveSessionServices(sdkContext);

  // The (operation, entityKind) this call resolves to — derived from the
  // `data` payload. Required on every governed response.
  const dispatchedCapability = resolveMetaDispatchedCapability(input.entityType, input.data);

  if (input.dry_run === true) {
    // targeting warnings (#229): response text only, from the input.
    const targetingWarnings: MetaWarning[] = [];
    const dryRun = await runMetaUpdateDryRun(
      { entityType: input.entityType, entityId: input.entityId, data: input.data },
      metaService,
      context,
      targetingWarnings
    );
    return attachMetaWarnings(
      {
        success: dryRun.wouldSucceed,
        entityId: input.entityId,
        entityType: input.entityType,
        timestamp: new Date().toISOString(),
        dryRun,
        dispatchedCapability,
      },
      targetingWarnings
    );
  }

  // The write outcome (#422): a failure before the Graph request is a refusal
  // with evidence, a failure of the request is classified by what Graph answered
  // (see META_WRITE_OUTCOME), and anything that cannot show the write did not
  // happen is unknown. The factory carries the attached outcome onto the error
  // answer.
  let dispatched = false;
  let before: Awaited<ReturnType<typeof captureMetaSnapshot>>;
  let result: unknown;
  let operationId: string | undefined;
  let writeStart = 0;
  try {
    // Fail fast on an empty or invalid update payload before hitting the Graph
    // API, applying the same symbolic validation the dry-run path uses (finding
    // M3). Without this, `data: z.record(z.any())` let any shape through on the
    // execute path while dry_run validated more strictly — a payload the tool
    // reports "would FAIL" under dry-run would otherwise execute for real.
    if (Object.keys(input.data).length === 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "`data` must contain at least one field to update a Meta Ads entity."
      );
    }
    const validationErrors = symbolicValidate(input.data);
    if (validationErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid update payload: ${validationErrors.map((e) => e.message).join("; ")}`
      );
    }

    // A terminal status (registry.json `terminalStatusValues`) is a one-way door:
    // confirm it as irreversible before the first write. An update that sets no
    // terminal value does not prompt.
    await assertTerminalTransitionsConfirmed({
      count: 1,
      entityLabel: input.entityType ?? "entity",
      terminalItems: findTerminalTransitions(TERMINAL_STATUS_VALUES, [
        { id: input.entityId, payload: input.data },
      ]),
      sdkContext,
    });

    // PR-D: capture pre-state before mutating. Best-effort — out-of-scope entity
    // types and read failures leave `before` undefined and consumers fall back
    // to the read-partner round-trip.
    before = await captureMetaSnapshot(metaService, input.entityType, input.entityId, context);

    dispatched = true;
    // Only the write's own answers count for its operation id, not the
    // before-snapshot's.
    writeStart = markUpstreamRecords();
    result = await metaService.updateEntity(input.entityId, input.data, context);
    operationId = sanitizeOperationId(recordedUpstreamTraceId("x-fb-trace-id", writeStart));
  } catch (error) {
    throw attachWriteFailureOutcome(error, {
      dispatched,
      upstream: metaWriteOutcomeOptions(writeStart),
    });
  }

  const success = (result as Record<string, unknown>)?.success === true;

  // Graph answered 2xx. Only `{ success: true }` confirms the write; any other
  // body leaves it unsettled, so it is unknown rather than applied or refused.
  const writeOutcome = success
    ? writeOutcomeApplied(operationId)
    : writeOutcomeUnknown(
        "Graph answered 2xx without `success: true`, so the write is not confirmed",
        operationId
      );

  // PR-D: Meta's update endpoint returns only `{ success: true }`, so we
  // re-read to populate `after`. Same best-effort semantics as `before`.
  const after = success
    ? await captureMetaSnapshot(metaService, input.entityType, input.entityId, context)
    : undefined;

  // targeting warnings (#229): response text only, from the input.
  return attachMetaWarnings(
    {
      success,
      entityId: input.entityId,
      entityType: input.entityType,
      timestamp: new Date().toISOString(),
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      dispatchedCapability,
      writeOutcome,
    },
    metaUpdateWarnings(input.data, "data")
  );
}

export function updateEntityResponseFormatter(result: UpdateEntityOutput): McpTextContent[] {
  if (result.dryRun) {
    return [
      {
        type: "text" as const,
        text: formatPreviewMessage({
          platform: "Meta",
          subject: `updating ${result.entityType ?? "entity"} ${result.entityId}`,
          dryRun: result.dryRun,
          timestamp: result.timestamp,
          details: formatMetaWarnings(metaWarningsOf(result)),
        }),
      },
    ];
  }
  const status = result.success ? "updated successfully" : "update returned unexpected response";
  const entityLabel = result.entityType ?? "Entity";
  return [
    {
      type: "text" as const,
      text:
        `${entityLabel} ${result.entityId} ${status}` +
        formatMetaWarnings(metaWarningsOf(result)) +
        `\n\nTimestamp: ${result.timestamp}`,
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
      platform: "meta_ads",
      contractPlatformSlug: "meta",
      contractToolSlug: "update_entity",
      // `meta_update_entity` is a multi-operation dispatcher: callers update
      // budget, status, schedule, targeting, etc. via the `data` payload, so
      // the contract advertises every canonical op it can express.
      operation: ["update_budget", "pause", "resume", "update_status", "update"],
      entityKinds: ["campaign", "ad_set", "ad"],
      entityIdArgs: ["entityId"],
      readPartner: {
        toolName: "meta_get_entity",
        argMap: { entityType: "entityType", entityId: "entityId" },
      },
      schemaVersion: 1,
      contractId: "meta.update_entity.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // PR-C wires `dry_run` (symbolic validator + symbolic apply via the
      // read partner). PR-D captures `before`/`after` snapshots on real
      // writes via the read partner (Meta's update endpoint returns only
      // `{ success: true }`).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      // Contract promises the governance admission layer requires: every
      // governed call validates the mutation and produces an expected
      // post-state (never `validationSource`/`expectedStateSource` "none").
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Pause a campaign",
      input: {
        entityType: "campaign",
        entityId: "23456789012345",
        data: { status: "PAUSED" },
      },
    },
    {
      label: "Update ad set budget",
      input: {
        entityType: "adSet",
        entityId: "23456789012345",
        data: { daily_budget: 10000 },
      },
    },
    {
      label: "Update ad set targeting",
      input: {
        entityType: "adSet",
        entityId: "23456789012345",
        data: {
          targeting: {
            age_min: 25,
            age_max: 55,
            geo_locations: { countries: ["US", "CA"] },
          },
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
