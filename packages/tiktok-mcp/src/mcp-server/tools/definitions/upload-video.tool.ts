// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { createHash } from "node:crypto";
import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { assertAccountScope } from "@cesteral/shared";
import {
  downloadFileToBuffer,
  McpError,
  JsonRpcErrorCode,
  pollUntilComplete,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeApplied,
  attachWriteFailureOutcome,
  markUpstreamRecords,
  sanitizeOperationId,
} from "@cesteral/shared";
import { tiktokWriteOutcomeOptions } from "../../../services/tiktok/write-outcome.js";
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
import { mcpConfig } from "../../../config/index.js"; // poll config only

const TOOL_NAME = "tiktok_upload_video";
const TOOL_TITLE = "Upload Video to TikTok Ads";
const TOOL_DESCRIPTION = `Upload a video to TikTok Ads Library from a URL.

The server downloads the video and uploads it to TikTok's ad video library.
Then waits (up to 5 minutes) for the video to appear in TikTok's video info.
If it has not appeared by then, the upload still succeeded: the videoId is
returned with \`processingStatus: "processing"\`. Do not upload it again.

**Video requirements:**
- Formats: MP4, MOV, AVI (H.264/H.265 codec recommended)
- Max file size: 500MB
- Min resolution: 540x960px (9:16), 960x540px (16:9), or 640x640px (1:1)
- Duration: 5 to 60 seconds for In-Feed ads

**Usage:** The returned videoId is used in ad creative payloads.`;

const ASSET_TYPE = "video";

export const UploadVideoInputSchema = z
  .object({
    advertiserId: z
      .string()
      .describe(
        "TikTok Advertiser ID (informational — the session-bound advertiser from authentication is used for API calls)"
      ),
    mediaUrl: z.string().url().describe("Publicly accessible URL of the video to upload"),
    videoName: z.string().optional().describe("Optional name for the video in the library"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the upload request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be video upload) without downloading or uploading anything. No asset is created."
      ),
  })
  .describe("Parameters for uploading a video to TikTok");

export const UploadVideoOutputSchema = z
  .object({
    videoId: z
      .string()
      .optional()
      .describe(
        "Video ID for use in ad creative payloads. Absent on a dry_run (nothing was uploaded)."
      ),
    videoName: z.string().optional(),
    processingStatus: z
      .enum(["ready", "processing"])
      .optional()
      .describe(
        "`ready` once TikTok's video info lists the video; `processing` if it was not listed in time. Absent on a dry_run."
      ),
    duration: z.number().optional().describe("Video duration in seconds"),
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
        "What the upload did: `applied` (TikTok answered `code: 0` and named the uploaded video id), `refused` (with evidence: a check before any TikTok request, such as a media URL that could not be fetched, or a real 4xx answer in TikTok's own envelope with a throttle or access-token code) or `unknown` (a timeout, a lost reply, a 5xx, an HTTP 200 envelope error, a `code: 0` answer that names no id). Present on every answer of a real upload, error answers included; absent on a dry run, which uploads nothing."
      ),
  })
  .describe("Uploaded TikTok video info");

type UploadVideoInput = z.infer<typeof UploadVideoInputSchema>;
type UploadVideoOutput = z.infer<typeof UploadVideoOutputSchema>;

/**
 * `data` of `file/video/ad/upload/` is an array holding one object ("for
 * compatibility reasons", TikTok API doc 1737587322856449).
 */
type TikTokVideoUploadResponse = Array<{ video_id?: string }>;

/** An item of `file/video/ad/info/` (doc 1740050161973250): it has no status field. */
interface TikTokVideoInfoItem {
  video_id: string;
  file_name?: string;
  duration?: number;
}

interface TikTokVideoInfoResponse {
  list?: TikTokVideoInfoItem[];
}

export async function uploadVideoLogic(
  input: UploadVideoInput,
  context: RequestContext,
  sdkContext?: SdkContext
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
    const dryRun = buildUploadEffectDryRun(input.mediaUrl);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);

  // The write outcome (#422): fetching the media and every check before the
  // TikTok upload request are refusals with evidence; a failure of the upload
  // request is classified by what TikTok answered (tiktokWriteOutcomeOptions);
  // anything that cannot show the upload did not happen is unknown. The
  // processing poll after the upload only reads, and never fails the call.
  let dispatched = false;
  let writeStart = 0;
  let videoId: string;
  try {
    assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

    const { buffer, contentType, filename } = await downloadFileToBuffer(
      input.mediaUrl,
      600_000, // 10 min for large videos
      context
    );

    // Per TikTok's AdUploadBody spec (official SDK): UPLOAD_BY_FILE requires
    // `video_signature` = MD5 of the video bytes, and the library name field is
    // `file_name` (there is no `video_name` request field).
    const fields: Record<string, string> = {
      upload_type: "UPLOAD_BY_FILE",
      video_signature: createHash("md5").update(buffer).digest("hex"),
    };
    if (input.videoName) fields.file_name = input.videoName;

    dispatched = true;
    writeStart = markUpstreamRecords();
    const uploadResult = (await tiktokService.uploadVideo(
      fields,
      { buffer, filename, contentType },
      context
    )) as TikTokVideoUploadResponse;

    // `code: 0` confirms the upload only when it names the video. Without an id
    // the call fails, and the failure is `unknown`: nothing shows whether TikTok
    // stored the file.
    const uploadedId = uploadResult?.[0]?.video_id;
    if (!uploadedId) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        "TikTok video upload failed: no video_id returned"
      );
    }
    videoId = uploadedId;
  } catch (error) {
    throw attachWriteFailureOutcome(error, {
      dispatched,
      upstream: tiktokWriteOutcomeOptions(writeStart),
    });
  }

  // The video is in the library from here on, so nothing below may fail the
  // call: an error would lose the videoId and invite a second upload.
  let videoInfo: TikTokVideoInfoItem | undefined;
  try {
    videoInfo = await pollUntilComplete<TikTokVideoInfoItem | undefined>({
      fetchStatus: async () => {
        // One read token per poll, from the session's bucket.
        try {
          const statusResult = (await tiktokService.getVideoInfo(
            [videoId],
            context
          )) as TikTokVideoInfoResponse;
          return statusResult.list?.find((item) => item.video_id === videoId);
        } catch {
          // TikTok answers with an error code while it is still transcoding.
          return undefined;
        }
      },
      // Info omits a video that cannot be used yet, so being listed is the signal.
      isComplete: (info) => info !== undefined,
      initialDelayMs: mcpConfig.tiktokVideoUploadPollIntervalMs,
      maxDelayMs: mcpConfig.tiktokVideoUploadPollIntervalMs,
      maxAttempts: mcpConfig.tiktokVideoUploadMaxPollAttempts,
      backoffFactor: 1,
    });
  } catch {
    videoInfo = undefined;
  }

  return {
    videoId,
    videoName: videoInfo?.file_name ?? input.videoName,
    duration: videoInfo?.duration,
    processingStatus: videoInfo ? "ready" : "processing",
    uploadedAt: new Date().toISOString(),
    effect: buildUploadedEffect(videoId),
    dispatchedCapability,
    writeOutcome: writeOutcomeApplied(sanitizeOperationId(videoId)),
  };
}

function buildUploadedEffect(videoId: string): EffectResult {
  return {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: videoId },
  };
}

/**
 * Symbolic effect dry-run for `upload_video`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes like ftp://) and
 * projects the would-be effect (a video asset upload). The upload fetches the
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
      text: `Video uploaded to TikTok!\n\nVideo ID: ${result.videoId}${result.videoName ? `\nName: ${result.videoName}` : ""}${result.duration !== undefined ? `\nDuration: ${result.duration}s` : ""}${result.processingStatus === "processing" ? "\n\nTikTok has not listed it yet (still processing). Do not upload it again; check the videoId before using it." : "\n\nUse videoId in your ad creative payload"}`,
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
      executableArgsExclude: ["dry_run"],
      platform: "tiktok",
      contractPlatformSlug: "tiktok",
      contractToolSlug: "upload_video",
      operation: ["upload"],
      // Effect-class: a media upload that creates an asset with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "tiktok.upload_video.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. TikTok has no
      // native upload validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a TikTok campaign video",
      input: {
        advertiserId: "1234567890",
        mediaUrl: "https://example.com/video.mp4",
        videoName: "Summer Campaign 2025",
      },
    },
  ],
  logic: uploadVideoLogic,
  responseFormatter: uploadVideoResponseFormatter,
  // videoName is read back from TikTok's video info (`file_name`) and may be a platform-assigned name (e.g. from the file) when the caller gave none.
  untrustedContent: {
    structuredPaths: ["$.videoName", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};
