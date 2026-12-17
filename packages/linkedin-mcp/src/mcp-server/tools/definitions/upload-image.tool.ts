// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { UploadOwnerUrnSchema } from "../utils/media-types.js";
import {
  downloadFileToBuffer,
  McpError,
  JsonRpcErrorCode,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  writeOutcomeApplied,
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

import { linkedinWriteOutcomeOptions } from "../../../services/linkedin/write-outcome.js";

const TOOL_NAME = "linkedin_upload_image";
const TOOL_TITLE = "Upload Image to LinkedIn Ads";
const TOOL_DESCRIPTION = `Upload an image to LinkedIn from a URL, on LinkedIn's Images API.

The server downloads the image, then sends two requests: \`POST /rest/images?action=initializeUpload\`
with the owner, and a PUT of the bytes to the upload URL LinkedIn returns. The result is an image URN
(\`urn:li:image:…\`), PROCESSING until LinkedIn marks it AVAILABLE.

**Owner:** \`ownerUrn\` is the organization (or person) that owns the image, normally the organization
whose page authors the post the ad sponsors. It is not the ad account.

**Image requirements:**
- Formats: JPG, PNG, GIF (GIF up to 250 frames)
- Fewer than 36,152,320 pixels
- Max file size: 5MB (checked before anything is sent)

**Usage:** put the imageUrn in a post's content.media.id (Posts API, not wrapped by this server), then
create the creative with content.reference set to that post's URN.`;

const ASSET_TYPE = "image";

export const UploadImageInputSchema = z
  .object({
    ownerUrn: UploadOwnerUrnSchema,
    mediaUrl: z.string().url().describe("Publicly accessible URL of the image to upload"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the upload request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be image upload) without downloading or uploading anything. No asset is created."
      ),
  })
  .describe("Parameters for uploading an image to LinkedIn");

export const UploadImageOutputSchema = z
  .object({
    imageUrn: z
      .string()
      .optional()
      .describe(
        "Image URN (urn:li:image:...) for a post's content.media.id. Absent on a dry_run (nothing was uploaded)."
      ),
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
        "What the upload did: `applied`, `refused` (with evidence: a check, or the download of the file, before any LinkedIn request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, or a failure after the first request left: the media may already exist upstream). Present on every answer of a real upload, error answers included; absent on a dry run, which writes nothing."
      ),
  })
  .describe("Uploaded LinkedIn image");

type UploadImageInput = z.infer<typeof UploadImageInputSchema>;
type UploadImageOutput = z.infer<typeof UploadImageOutputSchema>;

/**
 * The write outcome (#422, #444): a failure before the first LinkedIn request
 * (the download, the size check) is a refusal with evidence. An upload is several
 * requests; once the first has left, LinkedIn may hold the media, so every later
 * failure is `unknown` (`markLaterUploadStep`); a dry run states none.
 */
export async function uploadImageLogic(
  input: UploadImageInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UploadImageOutput> {
  if (input.dry_run === true) return runImageUpload(input, context, sdkContext, () => 0);
  return withWriteFailureOutcome(linkedinWriteOutcomeOptions(), (markDispatched) =>
    runImageUpload(input, context, sdkContext, markDispatched)
  );
}

async function runImageUpload(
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

  const { linkedInService } = resolveSessionServices(sdkContext);

  // Download and size-check the file BEFORE initializing the upload, so a bad
  // mediaUrl or an oversized file fails without leaving an initialized
  // image upstream. The size limit is the caller's input, so InvalidParams.
  const { buffer, contentType } = await downloadFileToBuffer(input.mediaUrl, 120_000, context);

  const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB
  if (buffer.length > MAX_IMAGE_SIZE) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Image file too large: ${(buffer.length / 1024 / 1024).toFixed(1)}MB exceeds LinkedIn's 5MB limit`
    );
  }

  markDispatched();
  const imageUrn = await linkedInService.uploadImage(input.ownerUrn, buffer, contentType, context);

  const effect: EffectResult = {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: imageUrn },
  };

  return {
    imageUrn,
    uploadedAt: new Date().toISOString(),
    effect,
    dispatchedCapability,
    // The upload's last request answered 2xx and the answers named the media.
    writeOutcome: writeOutcomeApplied(),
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
      text: `Image uploaded to LinkedIn.

Image URN: ${result.imageUrn}

LinkedIn processes it before it can be served. Put the imageUrn in a post's content.media.id, then create the creative with content.reference set to the post URN.`,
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
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "upload_image",
      operation: ["upload"],
      // Effect-class: a media upload that creates an asset with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: [],
      schemaVersion: 1,
      contractId: "linkedin_ads.upload_image.v1",
      // `dry_run` = symbolic validate + symbolic effect projection. LinkedIn has no
      // native upload validate/preview, so both axes are symbolic (honest true).
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a banner image for LinkedIn ads",
      input: {
        ownerUrn: "urn:li:organization:2414183",
        mediaUrl: "https://example.com/banner-1200x627.jpg",
      },
    },
  ],
  logic: uploadImageLogic,
  responseFormatter: uploadImageResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
