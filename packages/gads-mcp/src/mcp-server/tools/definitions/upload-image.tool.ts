// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  downloadFileToBuffer,
  CreativeAssetRefSchema,
  resolveCreativeAsset,
  checkCreativeAssetLimits,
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
  gadsRequestId,
  gadsWriteOutcomeOptions,
  mutateAnswerOutcome,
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
  CreativeAssetRef,
  CreativeAssetPlatformLimits,
} from "@cesteral/shared";

const TOOL_NAME = "gads_upload_image";
const TOOL_TITLE = "Upload Image Asset to Google Ads";
const TOOL_DESCRIPTION = `Upload an image to Google Ads as an ImageAsset from a URL.

The server downloads the image and creates an ImageAsset via AssetService (\`assets:mutate\`,
base64 \`imageAsset.data\`). The returned asset resource name is referenced by image ads and
extensions. This is a convenience wrapper over \`gads_create_entity\` (entityType \`asset\`) that
handles the download + base64 encoding for you.

**Image requirements:**
- Formats: JPEG, PNG, GIF
- Max file size: 5MB

Note: video assets reference a YouTube video ID rather than uploaded bytes; create them with
\`gads_upload_video\` (or \`gads_create_entity\`, entityType \`asset\`, \`youtubeVideoAsset\`).`;

const ASSET_TYPE = "image";

/** What Google Ads accepts for this upload; a media-library `asset` is checked against it before anything is fetched. */
const ASSET_LIMITS: CreativeAssetPlatformLimits = {
  platform: "Google Ads",
  allowedContentTypes: ["image/jpeg", "image/png", "image/gif"],
  maxBytes: 5 * 1024 * 1024,
};

/** `dry_run` is the only argument outside the write's identity; `asset` stays in the executable args so the decision token binds the exact asset. */
const EXECUTABLE_ARGS_EXCLUDE = ["dry_run"];
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB

/** Map a downloaded content type to the Google Ads ImageMimeType enum. */
function toImageMimeType(contentType: string): string | undefined {
  const ct = contentType.toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return "IMAGE_JPEG";
  if (ct.includes("png")) return "IMAGE_PNG";
  if (ct.includes("gif")) return "IMAGE_GIF";
  return undefined;
}

export const UploadImageInputSchema = z
  .object({
    customerId: CustomerIdSchema,
    name: z.string().min(1).describe("Asset name (unique within the account)"),
    mediaUrl: z
      .string()
      .url()
      .optional()
      .describe(
        "Publicly accessible URL of the image to upload. Give exactly one of `mediaUrl` or `asset`."
      ),
    asset: CreativeAssetRefSchema.optional().describe(
      "A media-library asset to upload instead of a URL. The server fetches its bytes at execution only (never on dry_run); the call carries no URL. Give exactly one of `mediaUrl` or `asset`."
    ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the upload request and returns an EffectDryRunResult under `dryRun` (expected effect = the would-be image asset) without downloading or creating anything. No asset is created."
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
  .describe("Parameters for uploading an image asset to Google Ads");

export const UploadImageOutputSchema = z
  .object({
    resourceName: z
      .string()
      .optional()
      .describe(
        "Asset resource name (customers/{id}/assets/{assetId}) for use in image ads/extensions. Absent on a dry_run (nothing was created)."
      ),
    result: z.record(z.string(), z.any()).optional().describe("Raw AssetService mutate response."),
    uploadedAt: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No asset was created."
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
        "What the write did: `applied` (Google Ads confirmed it with a resource name), `refused` (with evidence: a check that ran before any Google Ads request, or a 4xx in Google Ads' own error format whose status Google documents as rejecting the whole request, see docs/write-outcome.md) or `unknown` (a timeout, a lost reply, a 5xx, any other 4xx, or a 2xx that does not confirm the write; treat as possibly applied). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. `operationId` is Google's request id when it gave one."
      ),
  })
  .describe("Uploaded Google Ads image asset");

type UploadImageInput = z.infer<typeof UploadImageInputSchema>;
type UploadImageOutput = z.infer<typeof UploadImageOutputSchema>;

export async function uploadImageLogic(
  input: UploadImageInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<UploadImageOutput> {
  const dispatchedCapability: DispatchedCapability = {
    operation: "upload",
    canonicalEntityKind: null,
  };

  // Symbolic dry-run: validate the request and project the would-be effect.
  // No download, no API call.
  if (input.dry_run === true) {
    const dryRun = buildUploadEffectDryRun(input);
    return {
      uploadedAt: new Date().toISOString(),
      dryRun,
      dispatchedCapability,
    };
  }

  // The write outcome (#444): the media download and every check before the
  // `assets:mutate` request is a refusal with evidence; the answer decides the rest.
  return withWriteFailureOutcome(gadsWriteOutcomeOptions, async (markDispatched) => {
    const { gadsService } = resolveSessionServices(sdkContext);

    // A media-library asset is resolved through the control plane with this call's
    // decision token; a URL is downloaded as before.
    const { buffer, contentType } = input.asset
      ? await resolveCreativeAsset({
          asset: input.asset,
          executableArgsExclude: EXECUTABLE_ARGS_EXCLUDE,
          parsedArgs: input,
          limits: ASSET_LIMITS,
          context,
        })
      : await downloadFileToBuffer(input.mediaUrl as string, 120_000, context);
    if (buffer.length > MAX_IMAGE_SIZE) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `Image file too large: ${(buffer.length / 1024 / 1024).toFixed(1)}MB exceeds Google Ads' 5MB limit`
      );
    }
    const mimeType = toImageMimeType(contentType);
    if (!mimeType) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Unsupported image content type "${contentType}" — Google Ads image assets must be JPEG, PNG, or GIF`
      );
    }

    const since = markDispatched();
    const result = (await gadsService.createEntity(
      "asset",
      input.customerId,
      {
        name: input.name,
        type: "IMAGE",
        imageAsset: { data: buffer.toString("base64"), mimeType },
      },
      context
    )) as { results?: Array<{ resourceName?: string }> };

    const writeOutcome = mutateAnswerOutcome(result, 1, gadsRequestId(since));
    const resourceName = result?.results?.[0]?.resourceName;

    const effect: EffectResult = {
      effectKind: "asset_uploaded",
      summary: { asset_type: ASSET_TYPE, asset_handle: resourceName ?? "" },
    };

    return {
      ...(resourceName ? { resourceName } : {}),
      result: result as Record<string, unknown>,
      uploadedAt: new Date().toISOString(),
      effect,
      dispatchedCapability,
      writeOutcome,
    };
  });
}

/**
 * Symbolic effect dry-run for `upload_image`. Validates the request (mediaUrl
 * must be an http(s) URL — Zod's `.url()` admits other schemes) and projects
 * the would-be effect (an image asset). Both axes are symbolic: the dry run
 * makes no API call (MutateAssetsRequest.validateOnly is not used). Pure (no
 * I/O: no download, no create).
 */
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
          `Dry run: uploading an ${ASSET_TYPE} asset ${verdict} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No asset was created.` +
          (errs ? `\n${errs}` : "") +
          `\n\nTimestamp: ${result.uploadedAt}`,
      },
    ];
  }
  return [
    {
      type: "text" as const,
      text: `Image asset created in Google Ads!\n\nResource name: ${result.resourceName}\n\nReference it in image ads/extensions by this resource name.`,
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
      executableArgsExclude: EXECUTABLE_ARGS_EXCLUDE,
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "upload_image",
      operation: ["upload"],
      // Effect-class: creates an asset with no canonical entity snapshot.
      entityKinds: [],
      entityIdArgs: ["customerId"],
      schemaVersion: 1,
      contractId: "google_ads.upload_image.v1",
      // `dry_run` = symbolic validate + symbolic effect projection. It makes no
      // API call (MutateAssetsRequest.validateOnly is not used), so both axes
      // are symbolic.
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
      label: "Upload a banner image asset",
      input: {
        customerId: "1234567890",
        name: "Summer Banner 1200x628",
        mediaUrl: "https://example.com/banner-1200x628.jpg",
      },
    },
  ],
  logic: uploadImageLogic,
  responseFormatter: uploadImageResponseFormatter,
  // result is the raw AssetService response; the text prints only the new resource name. The dry run is symbolic, so $.dryRun is not declared.
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [],
  },
};
