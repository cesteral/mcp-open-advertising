// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Wire requests of `gads_attach_creative` (#236, governance-layer #2161): the
 * REAL tool logic over REAL session services (GAdsService, GAdsHttpClient, the
 * refresh-token adapter, a real `RateLimiter`) with only `fetch` stubbed.
 *
 * Expected shapes come from Google's Discovery document,
 *   https://googleads.googleapis.com/$discovery/rest?version=v26
 *   revision 20261110 (read 2026-11-17; the revision gads-wire-requests.test.ts
 *   cites). Schema names drop the `GoogleAdsGoogleadsV26` prefix.
 * The `login-customer-id` header name is not described by the Discovery
 * document: `basis: unverified (code-only)`, as in gads-wire-requests.test.ts.
 * No `developer-token` header is sent (sunset 2026-09-09; basis:
 * https://developers.google.com/google-ads/api/docs/api-policy/developer-token).
 *
 * The dry run (#525): `Services__MutateAdGroupAdsRequest.validateOnly` — "If
 * true, the request is validated but not executed. Only errors are returned,
 * not results." (same Discovery document; also
 * https://developers.google.com/google-ads/api/reference/rpc/latest/MutateAdGroupAdsRequest,
 * and the "validate_only" section of
 * https://developers.google.com/google-ads/api/docs/best-practices/testing).
 * A refusal is a 400 whose `error.details[]` holds a `GoogleAdsFailure`, each
 * error's `location.fieldPathElements` naming the request field (basis:
 * https://developers.google.com/google-ads/api/reference/rpc/latest/ErrorLocation).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mcpConfig } from "../../src/config/index.js";
import {
  attachCreativeLogic,
  attachCreativeTool,
  AttachCreativeInputSchema,
  AttachCreativeOutputSchema,
} from "../../src/mcp-server/tools/definitions/attach-creative.tool.js";
import {
  EffectDryRunResultSchema,
  JsonRpcErrorCode,
  NativeEffectDryRunResultSchema,
} from "@cesteral/shared";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GADS_HOST,
  TEST_ACCESS_TOKEN,
  TEST_CREDENTIALS,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

/** Discovery rootUrl `https://googleads.googleapis.com/` + path prefix `v26/`. */
const API = "https://googleads.googleapis.com/v26";
const CID = "1234567890";
const AD_GROUP = "9876543210";
const ASSET = `customers/${CID}/assets/42`;
const ctx = { requestId: "wire-req" } as any;

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession();
  sdk = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

function apiRequests(): WireRequest[] {
  return stub.to(GADS_HOST);
}

function routeAdGroupAdsMutate(response: unknown) {
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: `/v26/customers/${CID}/adGroupAds:mutate`,
    response,
  });
}

const input = {
  customerId: CID,
  adGroupId: AD_GROUP,
  name: "Banner 300x250",
  imageAssetResourceName: ASSET,
  finalUrl: "https://example.com/sale",
};

describe("gads_attach_creative → customers.adGroupAds.mutate create", () => {
  it("one POST with a PAUSED AdGroupAd whose image ad references the asset", async () => {
    routeAdGroupAdsMutate({
      results: [{ resourceName: `customers/${CID}/adGroupAds/${AD_GROUP}~555` }],
    });
    const out = await attachCreativeLogic(AttachCreativeInputSchema.parse(input), ctx, sdk);

    const reqs = apiRequests();
    expect(reqs).toHaveLength(1);
    const req = reqs[0]!;
    // basis: discovery `customers.adGroupAds.mutate` — httpMethod POST, path
    // `v26/customers/{+customerId}/adGroupAds:mutate`;
    // `Services__MutateAdGroupAdsRequest.operations[]`, each
    // `Services__AdGroupAdOperation.create` a `Resources__AdGroupAd`
    // { adGroup (resource name), status enum (… ENABLED | PAUSED | REMOVED),
    // ad `Resources__Ad` }. `Resources__Ad` has `name` ("currently only
    // supported for … ImageAd …"), `finalUrls` (string[]) and `imageAd`
    // `Common__ImageAdInfo`, whose `imageAsset` is `Common__AdImageAsset`
    // { asset: string (the asset resource name) }. `Resources__Ad.displayUrl`
    // ("The URL that appears in the ad description for some ad formats"):
    // basis: live validateOnly probe 2026-12-11 — an image ad without it is
    // answered `fieldError REQUIRED` at `operations[0].create.ad.display_url`,
    // and the same create with the final URL's hostname as displayUrl passes.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroupAds:mutate`);
    // basis: unverified (code-only) for the login-customer-id name; no
    // developer-token (sunset, see the file header).
    expect(req.headers["authorization"]).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
    expect(req.headers).not.toHaveProperty("developer-token");
    expect(req.headers["login-customer-id"]).toBe(TEST_CREDENTIALS.loginCustomerId);
    expect(req.body).toEqual({
      operations: [
        {
          create: {
            adGroup: `customers/${CID}/adGroups/${AD_GROUP}`,
            status: "PAUSED",
            ad: {
              name: "Banner 300x250",
              finalUrls: ["https://example.com/sale"],
              displayUrl: "example.com",
              imageAd: { imageAsset: { asset: ASSET } },
            },
          },
        },
      ],
    });

    // basis: `Services__MutateAdGroupAdResult` { resourceName, adGroupAd }.
    expect(out.resourceName).toBe(`customers/${CID}/adGroupAds/${AD_GROUP}~555`);
    expect(out.adId).toBe("555");
    expect(out.effect).toEqual({
      effectKind: "creative_attached",
      summary: {
        parent_kind: "ad_group",
        parent_id: AD_GROUP,
        asset_type: "image",
        asset_handle: ASSET,
        created_kind: "ad",
        created_id: `customers/${CID}/adGroupAds/${AD_GROUP}~555`,
        status: "PAUSED",
      },
    });
    expect(() => AttachCreativeOutputSchema.parse(out)).not.toThrow();
    // One mutate draws one token from the customer's bucket.
    expect(session.rateLimiter.getRemainingTokens(`gads:${CID}`)).toBe(
      mcpConfig.gadsRateLimitPerMinute - 1
    );
  });

  const expectedEffect = {
    effectKind: "creative_attached",
    summary: {
      parent_kind: "ad_group",
      parent_id: AD_GROUP,
      asset_type: "image",
      asset_handle: ASSET,
      created_kind: "ad",
      status: "PAUSED",
    },
  };

  it("dry_run sends the real call's body with validateOnly: true; a 2xx is a native yes", async () => {
    // basis: `Services__MutateAdGroupAdsRequest.validateOnly` (file header);
    // a validated request returns only errors, so the 200 body is empty.
    routeAdGroupAdsMutate({});
    const out = await attachCreativeLogic(
      AttachCreativeInputSchema.parse({ ...input, dry_run: true }),
      ctx,
      sdk
    );
    const dryReqs = apiRequests();
    expect(dryReqs).toHaveLength(1);
    const dry = dryReqs[0]!;

    // The real call, for comparison: same URL, same operations.
    stub.restore();
    stub = installFetchStub();
    routeAdGroupAdsMutate({
      results: [{ resourceName: `customers/${CID}/adGroupAds/${AD_GROUP}~555` }],
    });
    await attachCreativeLogic(AttachCreativeInputSchema.parse(input), ctx, sdk);
    const real = apiRequests()[0]!;

    expect(dry.method).toBe("POST");
    expect(dry.url).toBe(`${API}/customers/${CID}/adGroupAds:mutate`);
    expect(dry.url).toBe(real.url);
    expect(dry.body).toEqual({ ...(real.body as object), validateOnly: true });
    expect(real.body).not.toHaveProperty("validateOnly");

    expect(out.resourceName).toBeUndefined();
    expect(out.writeOutcome).toBeUndefined();
    expect(out.dryRun).toEqual({
      wouldSucceed: true,
      validationErrors: [],
      validationSource: "native_validator",
      expectedEffectSource: "symbolic",
      expectedEffect,
    });
    expect(out.dispatchedCapability).toEqual({ operation: "create", canonicalEntityKind: null });
    expect(() => NativeEffectDryRunResultSchema.parse(out.dryRun)).not.toThrow();
    expect(() => AttachCreativeOutputSchema.parse(out)).not.toThrow();
  });

  it("dry_run: a 400 GoogleAdsFailure is a native no, with the failing field", async () => {
    // basis: ErrorLocation.field_path_elements (file header). The error code
    // and size are the ones a live run answered for a 1200x628 image
    // (2026-12-11); the field path here is illustrative.
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      status: 400,
      response: {
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
              errors: [
                {
                  errorCode: { imageError: "UNEXPECTED_SIZE" },
                  message: "Image size is not allowed.",
                  location: {
                    fieldPathElements: [
                      { fieldName: "operations", index: 0 },
                      { fieldName: "create" },
                      { fieldName: "ad" },
                      { fieldName: "image_ad" },
                      { fieldName: "image_asset" },
                      { fieldName: "asset" },
                    ],
                  },
                },
                {
                  errorCode: { fieldError: "REQUIRED" },
                  message: "The required field was not present.",
                  location: {
                    fieldPathElements: [
                      { fieldName: "operations", index: 0 },
                      { fieldName: "create" },
                      { fieldName: "ad" },
                      { fieldName: "display_url" },
                    ],
                  },
                },
              ],
              requestId: "req-1",
            },
          ],
        },
      },
    });
    const out = await attachCreativeLogic(
      AttachCreativeInputSchema.parse({ ...input, dry_run: true }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(1);
    expect(apiRequests()[0]!.body).toMatchObject({ validateOnly: true });
    expect(out.dryRun).toEqual({
      wouldSucceed: false,
      validationErrors: [
        {
          code: "GOOGLE_ADS_VALIDATION",
          message:
            "[imageError=UNEXPECTED_SIZE] Image size is not allowed. (at operations[0].create.ad.image_ad.image_asset.asset)",
          field: "imageAssetResourceName",
        },
        {
          code: "GOOGLE_ADS_VALIDATION",
          message:
            "[fieldError=REQUIRED] The required field was not present. (at operations[0].create.ad.display_url)",
          field: "finalUrl",
        },
      ],
      validationSource: "native_validator",
      expectedEffectSource: "symbolic",
      expectedEffect,
    });
    expect(() => AttachCreativeOutputSchema.parse(out)).not.toThrow();
  });

  it("dry_run: a GoogleAdsFailure with no field path is still Google's native no", async () => {
    // basis: https://developers.google.com/google-ads/api/docs/concepts/api-structure
    // (a rejected request answers with a GoogleAdsFailure); ErrorLocation is
    // optional on a GoogleAdsError, so an error may carry no field path.
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      status: 400,
      response: {
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
              errors: [
                {
                  errorCode: { adGroupAdError: "CANNOT_CREATE_DEPRECATED_ADS" },
                  message: "This ad type is deprecated.",
                },
              ],
              requestId: "req-2",
            },
          ],
        },
      },
    });
    const out = await attachCreativeLogic(
      AttachCreativeInputSchema.parse({ ...input, dry_run: true }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(1);
    expect(apiRequests()[0]!.body).toMatchObject({ validateOnly: true });
    expect(out.dryRun?.wouldSucceed).toBe(false);
    expect(out.dryRun?.validationSource).toBe("native_validator");
    expect(out.dryRun?.validationErrors).toHaveLength(1);
    expect(out.dryRun?.validationErrors[0]).toMatchObject({ code: "GOOGLE_ADS_VALIDATION" });
    expect(out.dryRun?.validationErrors[0]).not.toHaveProperty("field");
    expect(out.dryRun?.validationErrors[0]!.message).toContain("This ad type is deprecated.");
    expect(() => AttachCreativeOutputSchema.parse(out)).not.toThrow();
  });

  it.each([
    ["a bare 400", { status: 400, response: "Bad Request" }],
    [
      "a 400 Google error with no GoogleAdsFailure",
      {
        status: 400,
        response: {
          error: { code: 400, message: "Invalid JSON payload.", status: "INVALID_ARGUMENT" },
        },
      },
    ],
    [
      "a 400 with an unrecognised detail type",
      {
        status: 400,
        response: {
          error: {
            code: 400,
            message: "Bad request.",
            status: "INVALID_ARGUMENT",
            details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest" }],
          },
        },
      },
    ],
  ])("dry_run: %s is no verdict, never native_validator", async (_l, r) => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      ...r,
    });
    await expect(
      attachCreativeLogic(AttachCreativeInputSchema.parse({ ...input, dry_run: true }), ctx, sdk)
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/no GoogleAdsFailure/),
    });
    expect(apiRequests()).toHaveLength(1);
    expect(apiRequests()[0]!.body).toMatchObject({ validateOnly: true });
  });

  it("dry_run: a local rejection sends nothing and is symbolic, never native", async () => {
    const out = await attachCreativeLogic(
      AttachCreativeInputSchema.parse({
        ...input,
        adGroupId: "ag-1",
        imageAssetResourceName: "customers/1111111111/assets/42",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
    expect(out.dryRun?.wouldSucceed).toBe(false);
    expect(out.dryRun?.validationSource).toBe("symbolic");
    expect(out.dryRun?.validationErrors.map((e) => e.code)).toEqual([
      "INVALID_AD_GROUP_ID",
      "ASSET_CUSTOMER_MISMATCH",
    ]);
    // A symbolic result is still a valid 2.8.0 effect dry run.
    expect(() => EffectDryRunResultSchema.parse(out.dryRun)).not.toThrow();
  });

  it.each([
    ["a 500", { status: 500, response: { error: { code: 500, status: "INTERNAL" } } }],
    ["a 503", { status: 503, response: { error: { code: 503, status: "UNAVAILABLE" } } }],
    ["a 401", { status: 401, response: { error: { code: 401, status: "UNAUTHENTICATED" } } }],
    [
      "a network error",
      {
        response: () => {
          throw new TypeError("fetch failed");
        },
      },
    ],
    [
      "a timeout",
      {
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      },
    ],
  ])("dry_run: %s is no verdict, so the dry run fails instead of claiming one", async (_l, r) => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      ...r,
    });
    await expect(
      attachCreativeLogic(AttachCreativeInputSchema.parse({ ...input, dry_run: true }), ctx, sdk)
    ).rejects.toThrow();
    const sent = apiRequests();
    expect(sent.length).toBeGreaterThanOrEqual(1);
    for (const req of sent) expect(req.body).toMatchObject({ validateOnly: true });
  });

  it("a mutate response with no ad group ad resource name is an error, not a silent success", async () => {
    routeAdGroupAdsMutate({ results: [{}] });
    await expect(
      attachCreativeLogic(AttachCreativeInputSchema.parse(input), ctx, sdk)
    ).rejects.toThrow(/no ad group ad resource name/);
  });
});

describe("gads_attach_creative input rules", () => {
  it("refuses a dashed customer id and a missing final URL", () => {
    expect(
      AttachCreativeInputSchema.safeParse({ ...input, customerId: "123-456-7890" }).success
    ).toBe(false);
    const { finalUrl: _finalUrl, ...noUrl } = input;
    expect(AttachCreativeInputSchema.safeParse(noUrl).success).toBe(false);
  });
});

describe("gads_attach_creative governance annotation", () => {
  it("is an effect-class write keyed on the ad group, binding every arg but dry_run", () => {
    expect(attachCreativeTool.annotations.cesteral).toMatchObject({
      kind: "write",
      writeClass: "effect",
      platform: "google_ads",
      contractId: "google_ads.attach_creative.v1",
      operation: ["create"],
      entityKinds: [],
      entityIdArgs: ["adGroupId"],
      executableArgsExclude: ["dry_run"],
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
    });
  });
});
