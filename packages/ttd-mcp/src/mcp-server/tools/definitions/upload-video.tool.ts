// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import path from "node:path";
import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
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
  writeOutcomeSchema,
  withWriteFailureOutcome,
} from "@cesteral/shared";
import {
  outcomeOfEntityAnswer,
  ttdWriteOutcomeOptions,
} from "../../../services/ttd/write-outcome.js";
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

const TOOL_NAME = "ttd_upload_video";
const TOOL_TITLE = "Upload a Hosted Video Creative to The Trade Desk";
const TOOL_DESCRIPTION = `Upload a video file to The Trade Desk and create a **TTD-hosted** video creative.

Unlike a third-party VAST creative (which references an externally-hosted VAST
tag via \`ttd_create_entity\`), this tool hosts the video *on* The Trade Desk. It
runs TTD's documented three-step flow for you:

1. \`POST /v3/creative/generateuploadurlforvideocreative\` — get a presigned upload URL.
2. \`PUT\` the downloaded video bytes to that URL.
3. \`POST /v3/creative\` with \`TradeDeskHostedVideoAttributes\` referencing the uploaded file.

**Video requirements:** .mp4, .mov, .webm, .wmv, .mpg, .mpeg or .flv (MP4/H.264
is safest). The video must be reachable at a public \`mediaUrl\` — the server
downloads it, then uploads the bytes to TTD.

Returns the created \`CreativeId\`. To serve it, attach it to ad groups with TTD's
\`creativeAdGroupAssociate\` GraphQL mutation (via \`ttd_graphql_query\`), or with
\`ttd_update_entity\` on the ad group's \`RTBAttributes.CreativeIds\` — that array
replaces the current one, so include the ad group's existing creative IDs.`;

const ASSET_TYPE = "video";

/** File extensions TTD accepts for `FileName` on the generate-URL call. */
const VIDEO_EXTENSIONS = new Set([".webm", ".mov", ".wmv", ".mpg", ".mpeg", ".mp4", ".flv"]);

/**
 * TTD takes the video's type from the file name, and a URL basename may carry
 * no usable extension: add one from the content type, or refuse before upload.
 */
function toVideoFileName(filename: string, contentType: string): string {
  if (VIDEO_EXTENSIONS.has(path.extname(filename).toLowerCase())) return filename;
  const derived = path.extname(ensureFilenameExtension("video", contentType));
  if (VIDEO_EXTENSIONS.has(derived)) return `${filename}${derived}`;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `Cannot tell the video format of "${filename}" (content type ${contentType}). TTD accepts ${[...VIDEO_EXTENSIONS].join(", ")}.`
  );
}

export const UploadVideoInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TTD platform ID of the owning advertiser"),
    mediaUrl: z.string().url().describe("Publicly accessible URL of the video file to upload"),
    creativeName: z.string().min(1).describe("Name of the creative (unique within the advertiser)"),
    clickThroughUrl: z.string().url().describe("Click-through URL of the creative"),
    landingPageUrl: z.string().url().describe("Landing page URL of the creative"),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be hosted video creative) without downloading, uploading, or creating anything."
      ),
  })
  .describe("Parameters for uploading a hosted video creative to The Trade Desk");

export const UploadVideoOutputSchema = z
  .object({
    creativeId: z
      .string()
      .optional()
      .describe(
        "The created CreativeId, for attaching to ad groups (GraphQL `creativeAdGroupAssociate`, or the ad group's `RTBAttributes.CreativeIds`). Absent on a dry_run."
      ),
    creative: z.record(z.string(), z.any()).optional().describe("Raw POST /v3/creative response."),
    uploadedAt: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. Nothing was uploaded or created."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `asset_uploaded` + scalar audit summary). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `upload` with `canonicalEntityKind: null` (effect class). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What the upload did: `applied` (TTD answered 2xx to the creative POST with the new CreativeId), `refused` (with evidence: a failure before any request to TTD, such as an unreadable `mediaUrl`; or an HTTP 429 from TTD to the first upload request, which TTD documents blocks the request) or `unknown` (any failure from the first TTD request on, a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 2xx without the CreativeId). Present on every answer of a real upload, error answers included; absent on a dry run, which uploads nothing."
      ),
  })
  .describe("Uploaded The Trade Desk hosted video creative");

type UploadVideoInput = z.infer<typeof UploadVideoInputSchema>;
type UploadVideoOutput = z.infer<typeof UploadVideoOutputSchema>;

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
  // No download, no upload, no create.
  if (input.dry_run === true) {
    const dryRun = buildUploadEffectDryRun(input.mediaUrl);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  const { ttdService } = resolveSessionServices(sdkContext);

  // The write outcome (#422): the download and the file-name check send nothing
  // to TTD, so a failure there is a refusal with evidence. From the first request
  // (the generate-URL POST) on, a failure is `unknown`: the three steps are one
  // upload and only the creative POST's own 2xx with a CreativeId confirms it.
  const creative = await withWriteFailureOutcome(ttdWriteOutcomeOptions, async (markDispatched) => {
    const { buffer, contentType, filename } = await downloadFileToBuffer(
      input.mediaUrl,
      300_000, // 5 min for large videos
      context
    );
    const fileName = toVideoFileName(filename, contentType);

    markDispatched();
    return ttdService.uploadVideoCreative(
      input.advertiserId,
      fileName,
      buffer,
      {
        creativeName: input.creativeName,
        clickThroughUrl: input.clickThroughUrl,
        landingPageUrl: input.landingPageUrl,
      },
      context
    );
  });

  const creativeId = creative?.CreativeId;

  const effect: EffectResult = {
    effectKind: "asset_uploaded",
    summary: { asset_type: ASSET_TYPE, asset_handle: creativeId ?? "" },
  };

  return {
    ...(creativeId ? { creativeId } : {}),
    creative: creative as unknown as Record<string, unknown>,
    uploadedAt: new Date().toISOString(),
    effect,
    dispatchedCapability,
    writeOutcome: outcomeOfEntityAnswer(creative, "CreativeId"),
  };
}

/**
 * Symbolic effect dry-run for `upload_video`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes) and projects
 * the would-be effect (a hosted video creative). TTD has no native
 * upload validate/preview, so both axes are symbolic. Pure (no I/O).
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
          `Dry run: uploading a hosted ${ASSET_TYPE} creative ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). Nothing was uploaded or created.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.uploadedAt}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Hosted video creative created in The Trade Desk!\n\nCreativeId: ${result.creativeId}\n\nAttach it to ad groups with the creativeAdGroupAssociate GraphQL mutation (ttd_graphql_query), or via ttd_update_entity on the ad group's RTBAttributes.CreativeIds (the array replaces the current one — include existing IDs).`,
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
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "upload_video",
      operation: ["upload"],
      // Effect-class: uploads bytes + creates a hosted creative; no canonical
      // entity snapshot is captured for the effect.
      entityKinds: [],
      entityIdArgs: ["advertiserId"],
      schemaVersion: 1,
      contractId: "ttd.upload_video.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      // `dry_run` = symbolic validate + symbolic effect projection. TTD has no
      // native asset-upload validate/preview, so both axes are symbolic.
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Upload a hosted video creative",
      input: {
        advertiserId: "adv123",
        mediaUrl: "https://example.com/promo-15s.mp4",
        creativeName: "Summer Promo 15s",
        clickThroughUrl: "https://example.com/summer",
        landingPageUrl: "https://example.com/summer",
      },
    },
  ],
  logic: uploadVideoLogic,
  responseFormatter: uploadVideoResponseFormatter,
  // The text names only the new creative's ID.
  untrustedContent: {
    structuredPaths: ["$.creative", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
