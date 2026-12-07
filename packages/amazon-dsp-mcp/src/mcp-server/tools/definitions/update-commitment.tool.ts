// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";
import {
  DryRunResultSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import { withAmazonDspFailureOutcome } from "../../../services/amazon-dsp/write-outcome.js";
import { WriteOutcomeField } from "../utils/write-outcome-fields.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  DSPCommitmentSchema,
  type DSPCommitmentT,
  type DSPCommitmentUpdateT,
} from "../../../services/amazon-dsp/v1-schemas.js";
import {
  buildCommitmentSnapshot,
  captureCommitmentSnapshot,
  resolveCommitmentDispatchedCapability,
  runCommitmentUpdateDryRun,
} from "../utils/commitment-dry-run.js";

const TOOL_NAME = "amazon_dsp_update_commitment";
const TOOL_TITLE = "Update an Amazon DSP commitment";
const TOOL_DESCRIPTION = `Update a single committed-spend agreement. Only fields included in
\`data\` are sent to Amazon; the underlying endpoint replaces those fields
and leaves the rest as-is.

Governed write: pre-write snapshot is captured through the
\`amazon_dsp_get_commitment\` read partner, the patch is symbolically
validated, and the response carries canonical \`before\` / \`after\` /
\`dispatchedCapability\` blocks so the governance control plane can audit
the change without an out-of-band pairing.

When \`dry_run: true\` the call returns a \`dryRun\` payload (symbolic
validation + symbolic post-state) without touching the commitment.`;

/**
 * Patch shape for the `data` field. Mirrors DSPCommitmentUpdate from the spec
 * but explicitly drops the required `commitmentId` — that field is sourced
 * from the top-level input arg so callers cannot smuggle a conflicting ID.
 *
 * `.passthrough()` accepts forward-compatible fields Amazon may add without
 * us regenerating. The `superRefine` forbids `commitmentId` in `data`
 * explicitly so a stale caller is surfaced with a clear error instead of
 * silently overwritten.
 */
export const CommitmentUpdatePatchSchema = z
  .object({
    advertiserIds: z.array(z.string().min(1)).max(1000).optional(),
    campaignIds: z.array(z.string().min(1)).max(1000).optional(),
    commitmentName: z.string().min(1).optional(),
    committedSpend: z.number().optional(),
    currencyCode: z.string().min(1).optional(),
    dealIds: z.array(z.string().min(1)).max(1000).optional(),
    endDateTime: z.string().datetime({ offset: true }).optional(),
    fulfillmentLevel: z.enum(["LEVEL_0", "LEVEL_5"]).optional(),
    spendCalculationMode: z.enum(["ADVERTISER_ACCOUNT", "CAMPAIGN", "MANAGER_ACCOUNT"]).optional(),
    startDateTime: z.string().datetime({ offset: true }).optional(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (
      "commitmentId" in value &&
      (value as { commitmentId?: unknown }).commitmentId !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "data.commitmentId is forbidden — pass `commitmentId` at the top level of the tool input instead.",
        path: ["commitmentId"],
      });
    }
  })
  .describe(
    "Fields to update (partial). All keys are optional. Pass `commitmentId` at the top level, not here."
  );

export const UpdateCommitmentInputSchema = z
  .object({
    profileId: z.string().min(1).describe("Amazon DSP Profile ID"),
    commitmentId: z.string().min(1).describe("The commitment ID to update"),
    data: CommitmentUpdatePatchSchema,
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the proposed mutation and returns a DryRunResult under `dryRun` without invoking the Amazon DSP API. The underlying commitment is never modified."
      ),
  })
  .describe("Parameters for updating an Amazon DSP commitment");

export const UpdateCommitmentOutputSchema = z
  .object({
    commitmentId: z.string(),
    updated: z.boolean(),
    timestamp: z.string().datetime(),
    commitment: DSPCommitmentSchema.optional().describe(
      "Updated commitment as returned by Amazon (real writes only)"
    ),
    dryRun: DryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. The mutation was NOT applied."
    ),
    before: NormalizedEntitySnapshotSchema.optional().describe(
      "Pre-write canonical snapshot, captured via the read partner. Undefined when the pre-read fails."
    ),
    after: NormalizedEntitySnapshotSchema.optional().describe(
      "Post-write canonical snapshot, normalised from the commitment returned by the update endpoint."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The (operation, entityKind) this call resolved to. Present on every response — dry-run and real write alike."
    ),
    writeOutcome: WriteOutcomeField,
  })
  .describe("Commitment update result");

type UpdateCommitmentInput = z.infer<typeof UpdateCommitmentInputSchema>;
type UpdateCommitmentOutput = z.infer<typeof UpdateCommitmentOutputSchema>;

export async function updateCommitmentLogic(
  input: UpdateCommitmentInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateCommitmentOutput> {
  const { amazonDspV1Service, boundProfileId } = resolveSessionServices(sdkContext);

  const dispatchedCapability = resolveCommitmentDispatchedCapability();

  // Fail fast on a mismatched account — BEFORE the dry-run branch, not only on
  // the real-execution path.
  //
  // `input.profileId` is REQUIRED by the schema but is never sent to Amazon:
  // `amazonDspV1Service` already carries the session-bound profile, and the id
  // is used only to LABEL the dry-run projection and the before/after
  // snapshots.
  //
  // The other write tools deliberately allow a mismatched id on dry-run,
  // because their dry-run is symbolic and touches no tenant data. This one is
  // different: `runCommitmentUpdateDryRun` calls `service.getCommitment`
  // through the session-bound service — reading profile A's commitment — and
  // then labels the projected snapshot with the caller's profileId. Gating only
  // the wet path left that misattribution live in governance PREVIEW data,
  // which is exactly what a reviewer approves from.
  if (input.dry_run === true) {
    assertAccountScope(input.profileId, boundProfileId, "profileId");
    const dryRun = await runCommitmentUpdateDryRun(
      {
        commitmentId: input.commitmentId,
        profileId: input.profileId,
        data: input.data as DSPCommitmentUpdateT,
      },
      amazonDspV1Service,
      context
    );
    return {
      commitmentId: input.commitmentId,
      updated: false,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // The write outcome (#444): a mismatched account is a refusal with evidence;
  // from `markDispatched` on, a failure is classified by what Amazon answered
  // (never a refusal, see AMAZON_DSP_WRITE_OUTCOME). A commitment moves money:
  // the update is `applied` only when Amazon's answer names the commitment that
  // was asked to change.
  let before: Awaited<ReturnType<typeof captureCommitmentSnapshot>> = undefined;
  const updated = await withAmazonDspFailureOutcome(async (markDispatched) => {
    assertAccountScope(input.profileId, boundProfileId, "profileId");

    // Best-effort pre-state capture. A read failure leaves `before` undefined
    // (mirrors update_entity behavior); the write still proceeds because a
    // missing pre-snapshot is non-fatal for the governance contract.
    before = await captureCommitmentSnapshot(
      amazonDspV1Service,
      input.commitmentId,
      input.profileId,
      context
    );

    markDispatched();
    return (await amazonDspV1Service.updateCommitment(
      { ...input.data, commitmentId: input.commitmentId } as DSPCommitmentUpdateT,
      context
    )) as DSPCommitmentT;
  });

  const confirmed =
    (updated as Record<string, unknown> | undefined)?.commitmentId === input.commitmentId;

  const after = buildCommitmentSnapshot(input.commitmentId, input.profileId, updated, {});

  return {
    commitmentId: input.commitmentId,
    updated: confirmed,
    commitment: updated,
    timestamp: new Date().toISOString(),
    ...(before ? { before } : {}),
    // Only an update Amazon's answer confirms carries a post-write snapshot.
    ...(confirmed ? { after } : {}),
    dispatchedCapability,
    writeOutcome: confirmed
      ? writeOutcomeApplied()
      : writeOutcomeUnknown(
          "Amazon answered 2xx with a commitment that does not carry the requested commitmentId, so the update is not confirmed"
        ),
  };
}

export function updateCommitmentResponseFormatter(
  result: UpdateCommitmentOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedStateSource } = result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errorLines = validationErrors.length
      ? "\n" + validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n")
      : "";
    return [
      {
        type: "text" as const,
        text: `Dry run: commitment update ${verdict} (validation: ${validationSource}, expected-state: ${expectedStateSource}). The commitment was NOT modified.${errorLines}\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Commitment ${result.commitmentId} updated successfully\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const updateCommitmentTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UpdateCommitmentInputSchema,
  outputSchema: UpdateCommitmentOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: true,
    cesteral: {
      kind: "write",
      writeClass: "entity",
      executableArgsExclude: ["dry_run"],
      platform: "amazon_dsp",
      contractPlatformSlug: "amazon_dsp",
      contractToolSlug: "update_commitment",
      // Single-operation tool: dispatcher always resolves to "update". No
      // status / budget / schedule sub-operations on the v1 commitment
      // surface — the endpoint takes a partial DSPCommitmentUpdate as one
      // unit.
      operation: ["update"],
      entityKinds: ["commitment"],
      entityIdArgs: ["commitmentId"],
      readPartner: {
        toolName: "amazon_dsp_get_commitment",
        argMap: { profileId: "profileId", commitmentId: "commitmentId" },
      },
      schemaVersion: 1,
      contractId: "amazon_dsp.update_commitment.v1",
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // Amazon's v1 commitment update endpoint exposes no native preview;
      // dry-run is symbolic apply (validation + post-state via read partner
      // + shallow patch merge). before/after are captured pre-write and
      // normalised from the commitment the update endpoint returns.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: true,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Increase committed spend",
      input: {
        profileId: "1234567890",
        commitmentId: "c-001",
        data: { committedSpend: 150000 },
      },
    },
    {
      label: "Dry run a name change",
      input: {
        profileId: "1234567890",
        commitmentId: "c-001",
        data: { commitmentName: "Q3 Upfront (revised)" },
        dry_run: true,
      },
    },
  ],
  logic: updateCommitmentLogic,
  responseFormatter: updateCommitmentResponseFormatter,
  // Formatter prints only commitmentId and symbolic validation text over caller input, so no content block carries platform text.
  untrustedContent: {
    structuredPaths: ["$.commitment", "$.dryRun", "$.before", "$.after", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
