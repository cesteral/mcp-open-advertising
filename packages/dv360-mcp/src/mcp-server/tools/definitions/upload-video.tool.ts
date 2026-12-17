// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  downloadFileToBuffer,
  CreativeAssetRefSchema,
  resolveCreativeAsset,
  checkCreativeAssetLimits,
  ensureFilenameExtension,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions } from "../../../services/dv360/write-outcome.js";
import type {
  RequestContext,
  McpTextContent,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  DryRunValidationError,
  CesteralWriteToolAnnotations,
  CreativeAssetRef,
  CreativeAssetPlatformLimits,
} from "@cesteral/shared";

const TOOL_NAME = "dv360_upload_video";
const TOOL_TITLE = "Upload Video to DV360";
const TOOL_DESCRIPTION = `Upload a video asset to a DV360 advertiser from a URL.

The server downloads the video and uploads it via the DV360 asset upload API.
DV360 uses the same /assets endpoint for both images and videos.
Returns the assetId which can be used when creating video creatives.

**Video requirements:**
- Formats: MP4, MOV, AVI, WEBM
- Check DV360 creative specs for duration/size requirements per creative type

**Usage:** The returned assetId is used when creating or updating DV360 video creatives.`;

const ASSET_TYPE = "video";

/** What DV360 accepts for this upload; a media-library `asset` is checked against it before anything is fetched. */
const ASSET_LIMITS: CreativeAssetPlatformLimits = {
  platform: "DV360",
  allowedContentTypes: ["video/mp4", "video/quicktime", "video/x-msvideo", "video/webm"],
  maxBytes: 1024 * 1024 * 1024,
};

/** `dry_run` is the only argument outside the write's identity; `asset` stays in the executable args so the decision token binds the exact asset. */
const EXECUTABLE_ARGS_EXCLUDE = ["dry_run"];

export const UploadVideoInputSchema = z
  .object({
    advertiserId: z.string().describe("DV360 Advertiser ID"),
    mediaUrl: z
      .string()
      .url()
      .optional()
      .describe(
        "Publicly accessible URL of the video to upload. Give exactly one of `mediaUrl` or `asset`."
      ),
    asset: CreativeAssetRefSchema.optional().describe(
      "A media-library asset to upload instead of a URL. The server fetches its bytes at execution only (never on dry_run); the call carries no URL. Give exactly one of `mediaUrl` or `asset`."
    ),
    displayName: z.string().optional().describe("Optional display name for the uploaded asset"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the upload request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be video upload) without downloading or uploading anything. No asset is created."
      ),
  })
  .superRefine((value, ctx) => {
    if ((value.mediaUrl === undefined) === (value.asset === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide exactly one of `mediaUrl` or `asset`",
        path: [value.asset === undefined ? "mediaUrl" : "asset"],
      });
    }
  })
  .describe("Parameters for uploading a video to DV360");

export const UploadVideoOutputSchema = z
  .object({
    assetId: z
      .string()
      .optional()
      .describe(
        "DV360 asset media ID for use in creative payloads. Absent on a dry_run (nothing was uploaded)."
      ),
    displayName: z.string().optional().describe("Asset display name"),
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
        "What the write did: `applied` (DV360 answered the upload with the created asset's media id), `refused` (with evidence: the media could not be fetched or a check failed before any DV360 request, or a DV360 4xx rejection in Google's error format) or `unknown` (a timeout, a lost reply, a 5xx, an unreadable 2xx, or a 2xx without a media id). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Uploaded video asset info");

type UploadVideoInput = z.infer<typeof UploadVideoInputSchema>;
type UploadVideoOutput = z.infer<typeof UploadVideoOutputSchema>;

export async function uploadVideoLogic(
  input: UploadVideoInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UploadVideoOutput> {
  // The write outcome (#422): a failure before the upload request (resolving or
  // downloading the media, a size check) is a refusal with evidence, a failure
  // of the request is classified by what DV360 answered
  // (services/dv360/write-outcome.ts); a dry run states none.
  return withWriteFailureOutcome(dv360WriteOutcomeOptions, (markDispatched) =>
    runUploadVideo(input, context, sdkContext, markDispatched)
  );
}

async function runUploadVideo(
  input: UploadVideoInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<UploadVideoOutput> {
  // Effect-class write: no canonical entity snapshot. The capability is
  // `upload` with a null entity kind on every response.
  const dispatchedCapability: DispatchedCapability = {
    operation: "upload",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect
  // (a video asset upload). No download, no API call.
  if (input.dry_run === true) {
    const dryRun = buildUploadEffectDryRun(input);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const { dv360Service } = resolveSessionServices(sdkContext);

  // A media-library asset is resolved through the control plane with this call's
  // decision token; a URL is downloaded as before.
  const { buffer, contentType, filename } = input.asset
    ? await resolveCreativeAsset({
        asset: input.asset,
        executableArgsExclude: EXECUTABLE_ARGS_EXCLUDE,
        parsedArgs: input,
        limits: ASSET_LIMITS,
        context,
      })
    : await downloadFileToBuffer(
        input.mediaUrl as string,
        300_000, // 5 min timeout for large videos
        context
      );

  // DV360 rejects uploads when the filename lacks an extension
  // (ASSET_UNKNOWN_FILE_EXTENSION). Borrow one from the response content-type
  // if the caller's displayName doesn't already include one.
  const effectiveName = ensureFilenameExtension(input.displayName ?? filename, contentType);

  const result = await dv360Service.uploadAsset(
    input.advertiserId,
    buffer,
    effectiveName,
    contentType,
    context,
    () => {
      markDispatched();
    }
  );

  // The upload answered 2xx with a readable body; only a media id in it
  // confirms the asset exists.
  const mediaId = result?.asset?.mediaId;
  if (typeof mediaId !== "string" || mediaId.length === 0) {
    return {
      displayName: effectiveName,
      uploadedAt: new Date().toISOString(),
      dispatchedCapability,
      writeOutcome: writeOutcomeUnknown(
        "DV360 answered the upload 2xx without an asset media id, so the upload is not confirmed"
      ),
    };
  }

  const effect: EffectResult = {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: result.asset.mediaId },
  };

  return {
    assetId: result.asset.mediaId,
    displayName: effectiveName,
    uploadedAt: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: writeOutcomeApplied(),
  };
}

/**
 * Symbolic effect dry-run for `upload_video`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes like ftp://) and
 * projects the would-be effect (a video asset upload). The upload fetches the
 * URL and streams it upstream — there is no native validate/preview — so both
 * axes are symbolic. Pure (no I/O: no download, no upload). */
function buildUploadEffectDryRun(input: {
  mediaUrl?: string;
  asset?: CreativeAssetRef;
}): EffectDryRunResult {
  const { mediaUrl, asset } = input;
  // An asset reference is checked against the platform's limits from its own
  // fields: nothing is resolved or fetched on a dry run.
  const validationErrors: DryRunValidationError[] = asset
    ? checkCreativeAssetLimits(asset, ASSET_LIMITS)
    : [];
  let protocolOk = true;
  if (mediaUrl !== undefined) {
    try {
      const parsed = new URL(mediaUrl);
      protocolOk = parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      protocolOk = false;
    }
  }
  if (!protocolOk) {
    validationErrors.push({
      code: "INVALID_MEDIA_URL",
      message: `mediaUrl must be an http(s) URL — got "${mediaUrl ?? ""}"`,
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

export function uploadVideoResponseFormatter(result: UploadVideoOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationErrors, validationSource, expectedEffectSource } =
      result.dryRun;
    const verdict = wouldSucceed ? "would succeed" : "would FAIL";
    const errs = validationErrors.map((e) => `  - [${e.code}] ${e.message}`).join("\n");
    return [
      {
        type: "text" as const,
        text:
          `Dry run: uploading a ${ASSET_TYPE} ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No asset was uploaded.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.uploadedAt}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: [
        "Video uploaded to DV360!",
        "",
        `Asset ID: ${result.assetId}`,
        `Display Name: ${result.displayName}`,
        `Uploaded: ${result.uploadedAt}`,
        "",
        "Use assetId when creating or updating DV360 video creatives.",
      ].join("\n"),
    },
  ];
}

export const uploadVideoTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: UploadVideoInputSchema,
  outputSchema: UploadVideoOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: EXECUTABLE_ARGS_EXCLUDE,
      platform: "dv360",
      contractPlatformSlug: "dv360",
      contractToolSlug: "upload_video",
      operation: ["upload"],
      // Effect-class: a media upload that creates an asset with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "dv360.upload_video.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. DV360 has no
      // native upload validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a campaign video",
      input: {
        advertiserId: "1234567890",
        mediaUrl: "https://example.com/campaign-video.mp4",
        displayName: "Summer Sale 2025 Video",
      },
    },
  ],
  logic: uploadVideoLogic,
  responseFormatter: uploadVideoResponseFormatter,
  // Output is the platform-generated asset id plus the locally derived filename (caller input or its own URL); no platform text.
  untrustedContent: { structuredPaths: ["$.writeOutcome.evidence"], contentBlocks: [] },
};
