// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  downloadFileToBuffer,
  McpError,
  JsonRpcErrorCode,
  pollUntilComplete,
  ReportTimeoutError,
  ReportFailedError,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  assertAccountScope,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  attachWriteOutcome,
} from "@cesteral/shared";
import {
  envelopeRequestId,
  unconfirmedAnswerError,
  withSnapchatWriteOutcome,
} from "../../../services/snapchat/write-outcome.js";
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
import { mcpConfig } from "../../../config/index.js";

const TOOL_NAME = "snapchat_upload_image";
const TOOL_TITLE = "Upload Image to Snapchat Ads";
const TOOL_DESCRIPTION = `Upload an image to Snapchat Ads Library from a URL.

The server downloads the image and uploads it to Snapchat's media library.
Returns the mediaId for use in creative payloads.

**Image requirements:**
- Formats: JPEG, PNG
- Max file size: 5MB
- Recommended dimensions: 1080x1920px (9:16 vertical), 1080x1080px (1:1)

**Usage:** The returned mediaId is used in creative payloads.`;

const ASSET_TYPE = "image";

export const UploadImageInputSchema = z
  .object({
    adAccountId: z.string().describe("Snapchat Ad Account ID"),
    mediaUrl: z.string().url().describe("Publicly accessible URL of the image to upload"),
    name: z.string().optional().describe("Name for the media in the library"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the upload request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be image upload) without downloading or uploading anything. No asset is created."
      ),
  })
  .describe("Parameters for uploading an image to Snapchat");

export const UploadImageOutputSchema = z
  .object({
    mediaId: z
      .string()
      .optional()
      .describe(
        "Media ID for use in creative payloads. Absent on a dry_run (nothing was uploaded)."
      ),
    mediaStatus: z.string().optional().describe("Media processing status"),
    uploadedAt: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No asset was uploaded."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `asset_uploaded` + scalar audit summary). Present on a confirmed execute. Effect writes carry no canonical entity snapshot."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `upload` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the upload did (media create, binary upload, processing): `applied` when Snapchat confirmed the media and it reached READY, `refused` (with evidence) when a check or the download failed before any Snapchat request, otherwise `unknown`: a media that was created but did not reach READY, a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm. Present on every answer of a real upload, error answers included; absent on a dry run, which uploads nothing. `operationId` is the `request_id` of Snapchat's media create answer."
      ),
  })
  .describe("Uploaded Snapchat image info");

type UploadImageInput = z.infer<typeof UploadImageInputSchema>;
type UploadImageOutput = z.infer<typeof UploadImageOutputSchema>;

/**
 * The write outcome (#422, #444). The upload is several steps: download the file
 * (no Snapchat request), create the media, send the binary, wait for READY. A
 * failure before the media create request leaves (the account scope, the
 * download, a size check) is a refusal with evidence. From the create request
 * on, a later failure is `unknown`: the media may exist. `applied` needs the
 * media to be confirmed and READY. A dry run states none.
 */
export async function uploadImageLogic(
  input: UploadImageInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UploadImageOutput> {
  return withSnapchatWriteOutcome((markDispatched) =>
    runUploadImage(input, context, sdkContext, markDispatched)
  );
}

async function runUploadImage(
  input: UploadImageInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<UploadImageOutput> {
  // Effect-class write: no canonical entity snapshot. The capability is
  // `upload` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "upload",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect
  // (an image asset upload). No download, no API call.
  if (input.dry_run === true) {
    const dryRun = buildUploadEffectDryRun(input.mediaUrl);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const { snapchatService, boundAdAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.adAccountId, boundAdAccountId, "adAccountId");

  const { buffer, contentType, filename } = await downloadFileToBuffer(
    input.mediaUrl,
    120_000,
    context
  );

  // Step 1: Create the media entity. The first request leaves here: a failure
  // from now on is unknown, since the media may exist.
  markDispatched();
  const createResult = await snapchatService.createMedia(
    input.adAccountId,
    { name: input.name ?? filename, type: "IMAGE" },
    context
  );

  const createdItem = createResult.media?.[0]?.media;
  const mediaId = createdItem?.id;
  const operationId = envelopeRequestId(createResult);
  if (!mediaId) {
    throw unconfirmedAnswerError(
      "Snapchat image upload failed: no media id returned from create step",
      operationId,
      {},
      JsonRpcErrorCode.InternalError
    );
  }

  // Step 2: Upload the binary
  await snapchatService.uploadMediaFile(mediaId, { buffer, filename, contentType }, context);

  // Step 3: Poll for READY status
  try {
    const finalStatus = await pollUntilComplete<string>({
      fetchStatus: async () => {
        const statusResult = await snapchatService.getMedia(mediaId, context);
        return statusResult.media?.[0]?.media?.media_status ?? "PENDING";
      },
      isComplete: (s) => s === "READY",
      isFailed: (s) => s === "FAILED",
      initialDelayMs: mcpConfig.snapchatImageUploadPollIntervalMs,
      maxDelayMs: mcpConfig.snapchatImageUploadPollIntervalMs,
      maxAttempts: mcpConfig.snapchatImageUploadMaxPollAttempts,
      backoffFactor: 1,
    });
    return {
      mediaId,
      mediaStatus: finalStatus,
      uploadedAt: new Date().toISOString(),
      effect: buildUploadedEffect(mediaId),
      dispatchedCapability,
      // The media was confirmed by the create answer and has reached READY.
      writeOutcome: writeOutcomeApplied(operationId),
    };
  } catch (error) {
    if (error instanceof ReportFailedError) {
      // The media exists but Snapchat could not process it: the write took
      // effect in part, so it is not a refusal and not an applied upload.
      throw attachWriteOutcome(
        new McpError(
          JsonRpcErrorCode.InternalError,
          `Snapchat image processing failed: status=${String(error.status)}`
        ),
        writeOutcomeUnknown(
          `Snapchat created media ${mediaId} but its processing ended as ${String(error.status)}`,
          operationId
        )
      );
    }
    if (error instanceof ReportTimeoutError) {
      throw attachWriteOutcome(
        new McpError(
          JsonRpcErrorCode.Timeout,
          `Snapchat image processing timed out before media reached READY status: mediaId=${mediaId}`,
          {
            mediaId,
            nextAction:
              "Retry later by checking the Snapchat media status, then use the mediaId only after status is READY.",
          },
          { cause: error }
        ),
        writeOutcomeUnknown(
          `Snapchat created media ${mediaId} and the binary was sent, but it did not reach READY in time`,
          operationId
        )
      );
    }
    throw error;
  }
}

function buildUploadedEffect(mediaId: string): EffectResult {
  return {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: mediaId },
  };
}

/**
 * Symbolic effect dry-run for `upload_image`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes like ftp://) and
 * projects the would-be effect (an image asset upload). The upload fetches the
 * URL and streams it upstream — there is no native validate/preview — so both
 * axes are symbolic. Pure (no I/O: no download, no upload). */
function buildUploadEffectDryRun(mediaUrl: string): EffectDryRunResult {
  const validationErrors: DryRunValidationError[] = [];
  let protocolOk: boolean;
  try {
    const parsed = new URL(mediaUrl);
    protocolOk = parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    protocolOk = false;
  }
  if (!protocolOk) {
    validationErrors.push({
      code: "INVALID_MEDIA_URL",
      message: `mediaUrl must be an http(s) URL — got "${mediaUrl}"`,
      field: "mediaUrl",
    });
  }

  const expectedEffect: EffectResult = {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE },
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

export function uploadImageResponseFormatter(result: UploadImageOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: uploading an ${ASSET_TYPE} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No asset was uploaded.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.uploadedAt}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Image uploaded to Snapchat!\n\nMedia ID: ${result.mediaId}${result.mediaStatus ? `\nStatus: ${result.mediaStatus}` : ""}\n\nUse mediaId in your creative payload`,
    },
  ];
}

export const uploadImageTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UploadImageInputSchema,
  outputSchema: UploadImageOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "snapchat",
      contractPlatformSlug: "snapchat",
      contractToolSlug: "upload_image",
      operation: ["upload"],
      // Effect-class: a media upload that creates an asset with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "snapchat.upload_image.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. Snapchat has no
      // native upload validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a Snapchat ad image",
      input: {
        adAccountId: "1234567890",
        mediaUrl: "https://example.com/banner.jpg",
        name: "Summer Banner",
      },
    },
  ],
  logic: uploadImageLogic,
  responseFormatter: uploadImageResponseFormatter,
  // mediaStatus is Snapchat's media_status enum (READY/PENDING); media name is not returned.
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
