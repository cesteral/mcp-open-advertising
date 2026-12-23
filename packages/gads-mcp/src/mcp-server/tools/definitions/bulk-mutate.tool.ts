// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  customerOfResourceName,
  getEntityTypeEnum,
  type GAdsEntityType,
} from "../utils/entity-mapping.js";
import { addParentValidationIssue } from "../utils/parent-id-validation.js";
import {
  assertGovernedEffectDryRun,
  assertTerminalTransitionsConfirmed,
  findTerminalTransitions,
  restrictToUpdateMask,
  terminalStatusValuesFor,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  bulkWriteOutcome,
  bulkRowOutcomeSchema,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  gadsWriteOutcomeOptions,
  mutateRowOutcome,
  partialFailureErrors,
} from "../../../services/gads/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  TerminalTransitionItem,
} from "@cesteral/shared";

const TOOL_NAME = "gads_bulk_mutate";
/** Google Ads' one-way statuses, from registry.json (`terminalStatusValues`). */
const TERMINAL_STATUS_VALUES = terminalStatusValuesFor(TOOL_NAME);
const TOOL_TITLE = "Bulk Mutate Google Ads Entities";
const EFFECT_KIND = "bulk_mutation";
const TOOL_DESCRIPTION = `Execute multiple create/update/remove operations in a single API call.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

All operations must target the same entity type and customer. By default, all operations
succeed or all fail atomically. Set \`partialFailure: true\` to allow partial success.

Each operation object must contain exactly one of:
- \`{ create: { ...fields } }\` — create a new entity
- \`{ update: { ...fields, resourceName: "customers/{id}/{type}/{entityId}" }, updateMask: "field1,field2" }\` — update
- \`{ remove: "customers/{id}/{type}/{entityId}" }\` — remove

Maximum: thousands of operations per call (subject to Google Ads API limits).

**Composite resource names required for:** \`ad\` → use \`customers/{id}/adGroupAds/{adGroupId}~{adId}\`, \`keyword\` → use \`customers/{id}/adGroupCriteria/{adGroupId}~{criterionId}\`.`;

export const BulkMutateInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to mutate"),
    customerId: CustomerIdSchema,
    operations: z
      .array(z.record(z.string(), z.any()))
      .min(1)
      .max(5000)
      .describe("Array of mutate operation objects (create/update/remove)"),
    partialFailure: z
      .boolean()
      .optional()
      .default(false)
      .describe("Allow partial success (default: false = atomic)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, symbolically validates the batch and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be bulk mutation) without calling the Google Ads API. No entities are mutated."
      ),
  })
  .superRefine((input, ctx) => {
    addParentValidationIssue(
      ctx,
      input.entityType as GAdsEntityType,
      input as Record<string, unknown>
    );
  })
  .describe("Parameters for bulk mutate operations");

export const BulkMutateOutputSchema = z
  .object({
    mutateResult: z.record(z.string(), z.any()).describe("Full mutate response"),
    operationCount: z.number(),
    successCount: z
      .number()
      .describe(
        "Operations the answer confirms as applied (a resource name for each, no error named against it)"
      ),
    failureCount: z
      .number()
      .describe(
        "Operations not confirmed as applied: failed under `partialFailure: true`, or without a result in the answer. Each row's `outcome` says which"
      ),
    results: z
      .array(
        z.object({
          index: z.number().describe("Position of the operation in `operations`"),
          success: z.boolean(),
          outcome: bulkRowOutcomeSchema.describe(
            "What this operation did: `applied` exactly when `success` is true. An operation Google Ads reports as failed in a 2xx partial-failure answer, or one whose result the answer does not carry, is `unknown`; treat it as possibly applied."
          ),
          resourceName: z.string().optional(),
          error: z.string().optional(),
        })
      )
      .optional()
      .describe("One row per operation, in order. Absent on a dry run."),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No entities were mutated."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bulk_mutation` + scalar batch audit summary). Present on a confirmed execute. A bulk mutation is governed as a single batch effect — it carries no per-entity canonical snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `bulk_job` with `canonicalEntityKind: null` (effect class; the governed result is the batch effect, not one entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Google Ads request stopped it (validation, a declined confirmation) or, without `partialFailure`, Google Ads rejected the whole request with a 4xx it documents as such (see docs/write-outcome.md), otherwise `unknown`: read each row's `outcome`. A row Google Ads reports as failed in a 2xx partial-failure answer is `unknown`, never `applied`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Bulk mutate result");

type BulkMutateInput = z.infer<typeof BulkMutateInputSchema>;
type BulkMutateOutput = z.infer<typeof BulkMutateOutputSchema>;

/** Every entity an operation names belongs to the call's `customerId`. */
function targetConflicts(input: BulkMutateInput) {
  const customer = {
    argument: "customerId",
    value: input.customerId,
    normalize: customerOfResourceName,
  };
  return input.operations.flatMap((op, i) => [
    ...payloadTargetConflicts(op, [{ ...customer, fields: ["remove"] }], `operations.${i}`),
    ...["create", "update"].flatMap((verb) =>
      payloadTargetConflicts(
        op?.[verb],
        [{ ...customer, fields: ["resourceName"] }],
        `operations.${i}.${verb}`
      )
    ),
  ]);
}

export async function bulkMutateLogic(
  input: BulkMutateInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BulkMutateOutput> {
  // Effect-class write: a bulk batch of N mutate operations is governed as a
  // single batch effect, not one canonical entity. Snapshot-level bulk
  // governance is deferred to a future `bulkEntity` contract (see project memory).
  const dispatchedCapability: DispatchedCapability = {
    operation: "bulk_job",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the batch and project the would-be effect. No
  // API call.
  if (input.dry_run === true) {
    const dryRun = buildBulkEffectDryRun(input);
    return {
      mutateResult: {},
      operationCount: input.operations.length,
      successCount: 0,
      failureCount: 0,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(dryRun, targetConflicts(input)),
      dispatchedCapability,
    };
  }

  // The write outcome (#444): a failure or a declined confirmation before the
  // :mutate request is a refusal with evidence; each operation states its own
  // outcome and the batch's follows from its rows (`bulkWriteOutcome`).
  // An error answer to a request sent with `partialFailure: true` is never a
  // refusal; an atomic request's is, for the codes in the set (docs/write-outcome.md).
  return withWriteFailureOutcome(
    (since) => gadsWriteOutcomeOptions(since, input.partialFailure === true),
    async (markDispatched) => {
      assertNoTargetConflicts(targetConflicts(input));

      const { gadsService } = resolveSessionServices(sdkContext);

      // A `remove`, or an `update` whose mask sets status REMOVED, cannot be undone.
      // Ask once for the whole batch, before the single :mutate call, listing those
      // operations. A batch of creates and ordinary updates does not prompt.
      await assertTerminalTransitionsConfirmed({
        count: input.operations.length,
        entityLabel: `${input.entityType} operation`,
        terminalItems: terminalOperationsOf(input.operations),
        sdkContext,
      });

      markDispatched();
      const result = await gadsService.bulkMutate(
        input.entityType as GAdsEntityType,
        input.customerId,
        input.operations,
        input.partialFailure,
        context
      );

      // One row per operation; applied only on a resource name for it and no error
      // named against it (a partialFailure answer is a 2xx, so a failed operation
      // is `unknown` here, never `applied`).
      const partial = partialFailureErrors(result);
      const rows = input.operations.map((_op, index) => {
        const row = mutateRowOutcome(result, index, partial);
        return {
          index,
          success: row.outcome === "applied",
          outcome: row.outcome,
          ...(row.resourceName ? { resourceName: row.resourceName } : {}),
          ...(row.error ? { error: row.error } : {}),
        };
      });

      // Google Ads can return HTTP 200 with per-operation failures, especially
      // under partialFailure:true, so the effect summary counts the rows the answer
      // confirms, never the operations merely sent.
      const succeeded = rows.filter((r) => r.outcome === "applied").length;
      const failed = rows.length - succeeded;

      const effect: EffectResult = {
        effectKind: EFFECT_KIND,
        summary: {
          entity_kind: input.entityType,
          requested: input.operations.length,
          succeeded,
          failed,
          partial_success: succeeded > 0 && failed > 0,
          partial_failure: input.partialFailure,
        },
      };

      return {
        mutateResult: result as Record<string, any>,
        operationCount: input.operations.length,
        successCount: succeeded,
        failureCount: failed,
        results: rows,
        timestamp: new Date().toISOString(),
        effect,
        dispatchedCapability,
        writeOutcome: bulkWriteOutcome(rows),
      };
    }
  );
}

/**
 * The operations of a batch that cannot be undone: every `remove` (the effect
 * of gads_remove_entity), and every `update` that sets a terminal status within
 * its `updateMask`. Pure (no I/O).
 */
function terminalOperationsOf(
  operations: ReadonlyArray<Record<string, any>>
): TerminalTransitionItem[] {
  const terminal: TerminalTransitionItem[] = [];
  operations.forEach((op, i) => {
    if (!op || typeof op !== "object") return;
    if ("remove" in op) {
      terminal.push({
        id: typeof op.remove === "string" ? op.remove : `operations[${i}]`,
        transitions: ["remove"],
      });
      return;
    }
    const update = op.update;
    if (update && typeof update === "object") {
      terminal.push(
        ...findTerminalTransitions(TERMINAL_STATUS_VALUES, [
          {
            id: typeof update.resourceName === "string" ? update.resourceName : `operations[${i}]`,
            payload: restrictToUpdateMask(
              update as Record<string, unknown>,
              typeof op.updateMask === "string" ? op.updateMask : undefined
            ),
          },
        ])
      );
    }
  });
  return terminal;
}

/**
 * Symbolic effect dry-run for `bulk_mutate`. Validates the batch (each operation
 * must be a non-empty object carrying exactly one of create/update/remove) and
 * projects the would-be effect (an N-operation bulk mutation of one entity kind).
 * Google Ads exposes no native validate for this raw-operations path, so both
 * axes are symbolic. Pure (no I/O).
 */
function buildBulkEffectDryRun(input: BulkMutateInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  input.operations.forEach((op, i) => {
    if (!op || typeof op !== "object" || Object.keys(op).length === 0) {
      validationErrors.push({
        code: "EMPTY_OPERATION",
        message: `operations[${i}] must be a non-empty mutate operation`,
        field: `operations.${i}`,
      });
      return;
    }
    const verbs = ["create", "update", "remove"].filter((v) => v in op);
    if (verbs.length !== 1) {
      validationErrors.push({
        code: "INVALID_OPERATION",
        message: `operations[${i}] must contain exactly one of create/update/remove (found: ${verbs.length === 0 ? "none" : verbs.join(", ")})`,
        field: `operations.${i}`,
      });
    }
  });

  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      entity_kind: input.entityType,
      requested: input.operations.length,
      partial_failure: input.partialFailure,
    },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: validationErrors.length === 0,
      validationErrors,
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function bulkMutateResponseFormatter(result: BulkMutateOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const n = result.dryRun.expectedEffect?.summary.requested ?? 0;
    const kind = result.dryRun.expectedEffect?.summary.entity_kind ?? "entity";
    return [
      {
        type: "text" as const,
        text:
          `Dry run: bulk mutation of ${String(n)} ${String(kind)} operation(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No entities were mutated.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Bulk mutate completed: ${result.operationCount} operations\n${JSON.stringify(result.mutateResult, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const bulkMutateTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BulkMutateInputSchema,
  outputSchema: BulkMutateOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "bulk_mutate",
      operation: ["bulk_job"],
      // Effect-class: a bulk batch is governed as one batch effect (no canonical
      // per-entity snapshot). Snapshot-level bulk governance is a future bulkEntity contract.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "google_ads.bulk_mutate.v1",
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Batch create ad groups",
      input: {
        entityType: "adGroup",
        customerId: "1234567890",
        operations: [
          {
            create: {
              name: "Brand Terms",
              campaign: "customers/1234567890/campaigns/123456",
              type: "SEARCH_STANDARD",
              status: "PAUSED",
              cpcBidMicros: "1500000",
            },
          },
          {
            create: {
              name: "Generic Terms",
              campaign: "customers/1234567890/campaigns/123456",
              type: "SEARCH_STANDARD",
              status: "PAUSED",
              cpcBidMicros: "2000000",
            },
          },
        ],
      },
    },
    {
      label: "Mixed operations with partial failure",
      input: {
        entityType: "campaign",
        customerId: "1234567890",
        operations: [
          {
            update: {
              resourceName: "customers/1234567890/campaigns/111",
              name: "Updated Campaign Name",
            },
            updateMask: "name",
          },
          { remove: "customers/1234567890/campaigns/222" },
        ],
        partialFailure: true,
      },
    },
  ],
  logic: bulkMutateLogic,
  responseFormatter: bulkMutateResponseFormatter,
  // mutateResult is the raw :mutate response, including partialFailureError messages. The dry run is symbolic (local validation only), so $.dryRun is not declared.
  untrustedContent: {
    structuredPaths: ["$.mutateResult", "$.results", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
