// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  JsonRpcErrorCode,
  McpError,
  elicitConversionUploadConfirmation,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  refusedBeforeDispatch,
} from "@cesteral/shared";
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
import {
  validateConversionFields,
  summarizeConversionOutcome,
  findDuplicateConversionIds,
} from "../utils/conversion-governance.js";
import {
  SA360_WRITE_OUTCOME_OPTIONS,
  conversionAnswerOutcome,
} from "../../../services/sa360-v2/write-outcome.js";

const TOOL_NAME = "sa360_update_conversions";
const TOOL_TITLE = "Update SA360 Conversions";
const TOOL_DESCRIPTION = `Update existing conversions in SA360 via the legacy v2 API (DoubleClick Search).

Modify previously uploaded offline conversion data. Each conversion must be identified by its conversionId and conversionTimestamp.

**Important:**
- Uses the legacy v2 API endpoint (PUT), not the Reporting API
- Maximum 200 conversions per request
- conversionId is required for updates: the advertiser-assigned ID the conversion was inserted with (you chose it at insert time; SA360 does not generate it)
- conversionTimestamp must match the original value exactly`;

const EFFECT_KIND = "conversions_updated";

const ConversionUpdateRowSchema = z.object({
  clickId: z.string().optional().describe("DS click ID for the conversion (v2 `clickId`)"),
  conversionId: z
    .string()
    .min(1)
    .describe(
      "Advertiser-assigned conversion ID the conversion was inserted with. Must be unique within the request."
    ),
  conversionTimestamp: z.string().describe("Original conversion timestamp (epoch milliseconds)"),
  revenueMicros: z.string().optional().describe("Updated revenue in micros"),
  currencyCode: z.string().optional().describe("ISO 4217 currency code"),
  quantityMillis: z.string().optional().describe("Updated conversion quantity in millis"),
  segmentationType: z.string().default("FLOODLIGHT").describe("Segment type"),
  segmentationName: z
    .string()
    .optional()
    .describe("Friendly segmentation identifier, e.g. Floodlight activity name"),
  segmentationId: z
    .string()
    .optional()
    .describe("Numeric segmentation identifier, e.g. Floodlight activity ID"),
  type: z.string().optional().describe("Conversion type"),
  state: z.string().optional().describe("Set to REMOVED to delete the conversion"),
  customMetric: z
    .array(z.object({ name: z.string(), value: z.number() }))
    .optional()
    .describe("Updated custom metric values"),
  customDimension: z
    .array(z.object({ name: z.string(), value: z.string() }))
    .optional()
    .describe("Updated custom dimension values"),
  adUserDataConsent: z
    .enum(["GRANTED", "DENIED"])
    .optional()
    .describe(
      "Consent for core platform services (v2 `adUserDataConsent`): GRANTED or DENIED. No default; omit when not specified."
    ),
});

export const UpdateConversionsInputSchema = z
  .object({
    agencyId: z.string().min(1).describe("SA360 agency ID"),
    advertiserId: z.string().min(1).describe("SA360 advertiser ID"),
    customerId: z
      .string()
      .regex(/^\d+$/, "customerId must be numeric")
      .optional()
      .describe(
        "Customer ID of the client account in the new Search Ads 360 experience (v2 `Conversion.customerId`). Optional; when given it is sent on every conversion next to agencyId and advertiserId."
      ),
    conversions: z
      .array(ConversionUpdateRowSchema)
      .min(1)
      .max(200)
      .describe("Conversion rows to update (max 200)"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the conversion rows and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be conversion update) without prompting for confirmation or calling the SA360 API. No conversions are updated."
      ),
  })
  .describe("Parameters for updating existing conversions");

export const UpdateConversionsOutputSchema = z
  .object({
    confirmed: z.boolean(),
    declineReason: z.string().optional(),
    result: z.record(z.string(), z.any()).describe("API response with updated conversion details"),
    requestedCount: z.number().describe("Number of conversion rows submitted for update"),
    updatedCount: z
      .number()
      .describe("Number of conversions SA360 acknowledged as accepted (HTTP 200 + row acceptance)"),
    failedCount: z.number().describe("Number of submitted rows SA360 did not acknowledge"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No conversions were updated."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `conversions_updated` + scalar, non-PII audit summary with requested/succeeded/failed counts). Present only when SA360 accepted at least one row. Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `upload_conversions` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the write did: `applied` (SA360 echoed every submitted conversion row with no row error), `refused` (with evidence: a check that ran before any SA360 request, or a declined confirmation) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, or a 2xx that does not confirm every row; treat as possibly applied). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Conversion update result");

type UpdateConversionsInput = z.infer<typeof UpdateConversionsInputSchema>;
type UpdateConversionsOutput = z.infer<typeof UpdateConversionsOutputSchema>;

export async function updateConversionsLogic(
  input: UpdateConversionsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UpdateConversionsOutput> {
  // Effect-class write: an offline conversion update has no canonical ad-entity
  // snapshot. The capability is `upload_conversions` with a null entity kind.
  const dispatchedCapability: DispatchedCapability = {
    operation: "upload_conversions",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the conversion rows and project the would-be
  // effect. No confirmation prompt, no API call.
  if (input.dry_run === true) {
    const dryRun = buildEffectDryRun(input);
    return {
      confirmed: true,
      result: {},
      requestedCount: 0,
      updatedCount: 0,
      failedCount: 0,
      timestamp: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // The write outcome (#444): a failure or decline before the SA360 request is a
  // refusal with evidence; the answer decides the rest (SA360_WRITE_OUTCOME_OPTIONS).
  return withWriteFailureOutcome(SA360_WRITE_OUTCOME_OPTIONS, async (markDispatched) => {
    // v2 requires a unique conversionId per conversion in a request; refuse
    // before prompting or spending an API call.
    const duplicates = findDuplicateConversionIds(input.conversions);
    if (duplicates.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        duplicates.map((d) => `conversion[${d.index}]: ${d.message}`).join("; ")
      );
    }

    const confirmed = await elicitConversionUploadConfirmation({
      count: input.conversions.length,
      operation: "update",
      impactPreview: input.conversions.map((c) => c.conversionId),
      sdkContext,
    });
    if (!confirmed) {
      return {
        confirmed: false,
        declineReason: "user_declined",
        result: {},
        requestedCount: 0,
        updatedCount: 0,
        failedCount: 0,
        timestamp: new Date().toISOString(),
        dispatchedCapability,
        writeOutcome: refusedBeforeDispatch(
          "The conversion update was declined at the confirmation prompt"
        ),
      };
    }

    const { conversionService } = resolveSessionServices(sdkContext);

    markDispatched();
    const result = await conversionService.updateConversions(
      input.agencyId,
      input.advertiserId,
      input.conversions,
      context,
      input.customerId
    );

    // Reconcile the API response against the request: SA360 can return HTTP 200
    // while rejecting individual rows. Only count rows the API acknowledged.
    const outcome = summarizeConversionOutcome(result, input.conversions.length);

    // Effect emitted ONLY when SA360 accepted at least one row. A fully-rejected
    // update is not a completed conversion write — emitting an effect would record
    // a governance action that did not happen. The summary is scalar-only and
    // non-PII (no conversionId/clickId/revenue rows or raw payloads).
    const effect: EffectResult | undefined =
      outcome.succeeded > 0
        ? {
            effectKind: EFFECT_KIND,
            summary: {
              agency_id: input.agencyId,
              advertiser_id: input.advertiserId,
              requested_count: outcome.requested,
              succeeded_count: outcome.succeeded,
              failed_count: outcome.failed,
              operation: "update",
            },
          }
        : undefined;

    return {
      confirmed: true,
      result: result as Record<string, any>,
      requestedCount: outcome.requested,
      updatedCount: outcome.succeeded,
      failedCount: outcome.failed,
      timestamp: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome: conversionAnswerOutcome(result, input.conversions.length),
    };
  });
}

/**
 * Symbolic effect dry-run for `update_conversions`. SA360's legacy v2 API has no
 * native conversion validate/preview, so both axes are symbolic. Reuses the
 * canonical {@link validateConversionFields} validator (shared with
 * `sa360_validate_conversion`) per row, then projects the optimistic scalar
 * would-be effect (all rows accepted). Pure (no I/O).
 */
function buildEffectDryRun(input: UpdateConversionsInput): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  input.conversions.forEach((c, i) => {
    for (const issue of validateConversionFields("update", c).errors) {
      validationErrors.push({
        code: issue.code,
        message: `conversion[${i}]: ${issue.message}`,
        field: `conversions[${i}].${issue.field}`,
      });
    }
  });
  for (const dup of findDuplicateConversionIds(input.conversions)) {
    validationErrors.push({
      code: dup.code,
      message: `conversion[${dup.index}]: ${dup.message}`,
      field: `conversions[${dup.index}].${dup.field}`,
    });
  }

  const requested = input.conversions.length;
  const expectedEffect: EffectResult = {
    effectKind: EFFECT_KIND,
    summary: {
      agency_id: input.agencyId,
      advertiser_id: input.advertiserId,
      requested_count: requested,
      succeeded_count: requested,
      failed_count: 0,
      operation: "update",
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

export function updateConversionsResponseFormatter(
  result: UpdateConversionsOutput
): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    const count = result.dryRun.expectedEffect?.summary.requested_count ?? 0;
    return [
      {
        type: "text" as const,
        text:
          `Dry run: updating ${String(count)} conversion(s) ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No conversions were updated.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  if (!result.confirmed) {
    return [
      {
        type: "text" as const,
        text: `Conversion update cancelled by user.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const failedNote =
    result.failedCount > 0 ? ` (${result.failedCount} row(s) not acknowledged by SA360)` : "";
  return [
    {
      type: "text" as const,
      text: `Accepted ${result.updatedCount} of ${result.requestedCount} conversion(s)${failedNote}\n\n${JSON.stringify(result.result, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const updateConversionsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UpdateConversionsInputSchema,
  outputSchema: UpdateConversionsOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: true,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "sa360",
      contractPlatformSlug: "sa360",
      contractToolSlug: "update_conversions",
      operation: ["upload_conversions"],
      // Effect-class: an offline conversion update has no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "sa360.update_conversions.v1",
      // `dry_run` = symbolic validate + symbolic effect projection. SA360's legacy
      // v2 API has no native conversion validate/preview, so both axes are symbolic.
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
      label: "Update a conversion's revenue",
      input: {
        agencyId: "12345",
        advertiserId: "67890",
        conversions: [
          {
            clickId: "EAIaIQobChMI...",
            conversionId: "order-10001",
            conversionTimestamp: "1700000000000",
            revenueMicros: "10000000",
            segmentationType: "FLOODLIGHT",
            segmentationId: "11111",
          },
        ],
      },
    },
    {
      label: "Remove a conversion",
      input: {
        agencyId: "12345",
        advertiserId: "67890",
        conversions: [
          {
            clickId: "EAIaIQobChMI...",
            conversionId: "order-10001",
            conversionTimestamp: "1700000000000",
            segmentationType: "FLOODLIGHT",
            segmentationId: "11111",
            state: "REMOVED",
          },
        ],
      },
    },
  ],
  logic: updateConversionsLogic,
  responseFormatter: updateConversionsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
