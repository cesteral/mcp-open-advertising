// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import path from "node:path";
import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { AccountIdSchema } from "../utils/account-id.js";
import {
  downloadFileToBuffer,
  ensureFilenameExtension,
  McpError,
  JsonRpcErrorCode,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeApplied,
  sanitizeOperationId,
} from "@cesteral/shared";
import { withAmazonDspFailureOutcome } from "../../../services/amazon-dsp/write-outcome.js";
import { WriteOutcomeField } from "../utils/write-outcome-fields.js";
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

const TOOL_NAME = "amazon_dsp_upload_video";
const TOOL_TITLE = "Upload a Video Asset to Amazon DSP (Creative Asset Library)";
const TOOL_DESCRIPTION = `Upload a video file to Amazon's Creative Asset Library for use in Amazon DSP video creatives.

A DSP video creative references an \`assetId\` from the account's Creative Asset
Library. This tool runs Amazon's documented three-step upload flow for you:

1. \`POST /assets/upload\` — register a 15-minute presigned upload location.
2. \`PUT\` the downloaded video bytes to that URL.
3. \`POST /assets/register\` — register the uploaded file as a \`VIDEO\` asset of the DSP
   advertiser \`accountId\`.

The video must be reachable at a public \`mediaUrl\` — the server downloads it,
then uploads the bytes to Amazon. Returns the registered \`assetId\` and \`assetVersion\`, which a DSP
video ad references (\`amazon_dsp_create_entity\`, entityType \`creative\`, adType \`VIDEO\`:
\`creative.videoCreative.onlineVideoSettings.videos: { assetId, assetVersion }\`).`;

const ASSET_TYPE = "video";

export const UploadVideoInputSchema = z
  .object({
    accountId: AccountIdSchema,
    name: z.string().min(1).describe("Asset name in the Creative Asset Library"),
    mediaUrl: z.string().url().describe("Publicly accessible URL of the video file to upload"),
    asinList: z
      .array(z.string())
      .optional()
      .describe("Optional ASINs to tag the asset with, to aid discovery/search"),
    tags: z.array(z.string()).optional().describe("Optional free-form tags for the asset"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be video asset) without downloading, uploading, or registering anything."
      ),
  })
  .describe("Parameters for uploading a video asset to Amazon's Creative Asset Library");

export const UploadVideoOutputSchema = z
  .object({
    assetId: z
      .string()
      .optional()
      .describe(
        "The registered assetId, referenced by DSP video creatives. Absent on a dry_run (nothing was registered)."
      ),
    assetVersion: z
      .string()
      .optional()
      .describe("Version of the registered asset; a DSP video creative needs it with the assetId."),
    asset: z.record(z.string(), z.any()).optional().describe("Raw /assets/register response."),
    uploadedAt: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was uploaded or registered."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `asset_uploaded` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `upload` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: WriteOutcomeField,
  })
  .describe("Uploaded Amazon DSP video asset");

type UploadVideoInput = z.infer<typeof UploadVideoInputSchema>;
type UploadVideoOutput = z.infer<typeof UploadVideoOutputSchema>;

// The DSP program context Amazon uses to scope an asset to DSP advertisers.
const DSP_PROGRAM_NAME = "AMAZON_DSP";

const VIDEO_EXTENSION = /^\.(mp4|mov|m4v|mpg|mpeg|wmv|avi|webm|flv)$/i;

/**
 * Amazon wants the extension in `fileName`, and a URL basename may carry none:
 * add one from the content type, or refuse before upload.
 */
function toVideoFileName(filename: string, contentType: string): string {
  if (VIDEO_EXTENSION.test(path.extname(filename))) return filename;
  const derived = path.extname(ensureFilenameExtension("video", contentType));
  if (VIDEO_EXTENSION.test(derived)) return `${filename}${derived}`;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `Cannot tell the video format of "${filename}" (content type ${contentType}).`
  );
}

export async function uploadVideoLogic(
  input: UploadVideoInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UploadVideoOutput> {
  const dispatchedCapability: DispatchedCapability = {
    operation: "upload",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect.
  // No download, no upload, no register.
  if (input.dry_run === true) {
    const dryRun = buildUploadEffectDryRun(input.mediaUrl);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // The write outcome (#444). The upload is three requests: register a
  // location, PUT the bytes, register the asset. The download of `mediaUrl` and
  // the file-name check send nothing to Amazon, so a failure of either is a
  // refusal with evidence. From `markDispatched` on, which is before the first
  // Amazon request, every failure is `unknown`: a later step failing (the PUT,
  // the registration, a registration with no assetId) leaves an upload location
  // or an asset that may exist. The upload is `applied` only when the
  // registration names the asset.
  const { assetId, asset } = await withAmazonDspFailureOutcome(async (markDispatched) => {
    const { amazonDspService } = resolveSessionServices(sdkContext);

    const { buffer, contentType, filename } = await downloadFileToBuffer(
      input.mediaUrl,
      300_000, // 5 min for large videos
      context
    );

    const registerFields: Record<string, unknown> = {
      name: input.name,
      assetType: "VIDEO",
      registrationContext: {
        associatedPrograms: [
          { programName: DSP_PROGRAM_NAME, metadata: { dspAdvertiserId: input.accountId } },
        ],
      },
      ...(input.asinList?.length ? { asinList: input.asinList } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
    };
    const fileName = toVideoFileName(filename, contentType);

    markDispatched();
    const { asset } = await amazonDspService.uploadCreativeAsset(
      input.accountId,
      fileName,
      buffer,
      contentType,
      registerFields,
      context
    );

    const assetId = asset?.assetId;
    if (typeof assetId !== "string" || assetId === "") {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        "Amazon asset registration returned no assetId"
      );
    }
    return { assetId, asset };
  });
  const assetVersion = asset.versionId as string | undefined;

  const effect: EffectResult = {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: assetId },
  };

  return {
    assetId,
    ...(assetVersion ? { assetVersion } : {}),
    asset,
    uploadedAt: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: writeOutcomeApplied(sanitizeOperationId(assetId)),
  };
}

/**
 * Symbolic effect dry-run for `upload_video`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes) and projects
 * the would-be effect (a video asset). Amazon has no native asset-upload
 * validate/preview, so both axes are symbolic. Pure (no I/O).
 */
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
          `Dry run: uploading a ${ASSET_TYPE} asset ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was uploaded or registered.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.uploadedAt}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Video asset registered in Amazon's Creative Asset Library!\n\nassetId: ${result.assetId}${result.assetVersion ? `\nassetVersion: ${result.assetVersion}` : ""}\n\nReference it from a DSP video creative.`,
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
      platform: "amazon_dsp",
      contractPlatformSlug: "amazon_dsp",
      contractToolSlug: "upload_video",
      operation: ["upload"],
      // Effect-class: uploads + registers an asset; no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "amazon_dsp.upload_video.v1",
      // States what the write did on every answer of a real write (#444).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. Amazon has no
      // native asset-upload validate/preview, so both axes are symbolic.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a video asset for DSP creatives",
      input: {
        accountId: "5550001112223",
        name: "Summer Promo 15s",
        mediaUrl: "https://example.com/promo-15s.mp4",
      },
    },
  ],
  logic: uploadVideoLogic,
  responseFormatter: uploadVideoResponseFormatter,
  // Formatter prints only the assetId and version (and caller mediaUrl on dry-run), so no content block carries platform text.
  untrustedContent: {
    structuredPaths: ["$.asset", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
