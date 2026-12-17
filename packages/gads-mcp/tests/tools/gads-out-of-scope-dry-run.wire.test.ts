// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Dry runs of the out-of-scope kinds (ad, keyword, asset). They resolve
 * `canonicalEntityKind: null`, are token-gated but not snapshot-governed, so
 * the dry run runs the native validateOnly mutate and returns its verdict with
 * no expected post-state. Live, `gads_create_entity` dry_run for an `ad` threw
 * `dry-run could not produce an expected post-state (expectedStateSource "none")`.
 *
 * basis: Google Ads API v26 Discovery document
 * (https://googleads.googleapis.com/$discovery/rest?version=v26, revision
 * 20261110): every `customers.<collection>.mutate` is POST
 * `v26/customers/{+customerId}/<collection>:mutate`, and
 * `Services__Mutate<Collection>Request.validateOnly` — "If true, the request is
 * validated but not executed."
 * basis: Google Ads API reference, ErrorLocation
 * (https://developers.google.com/google-ads/api/reference/rpc/latest/ErrorLocation)
 * — `field_path_elements` name the invalid request field.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createEntityLogic,
  CreateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import {
  updateEntityLogic,
  UpdateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import {
  removeEntityLogic,
  RemoveEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/remove-entity.tool.js";
import {
  validateEntityLogic,
  ValidateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/validate-entity.tool.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GADS_HOST,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

const API = "https://googleads.googleapis.com/v26";
const CID = "1234567890";
const ctx = { requestId: "oos-dry-run" } as any;

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession("gads-oos-dry-run");
  sdk = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

function mutates() {
  return stub.to(GADS_HOST).filter((r) => r.path.endsWith(":mutate"));
}

/** A Google Ads 400 for a missing required field, as answered live. */
const REQUIRED_FIELD_400 = {
  error: {
    code: 400,
    message: "Request contains an invalid argument.",
    status: "INVALID_ARGUMENT",
    details: [
      {
        "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
        errors: [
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
};

describe("out-of-scope kinds: dry run is native validateOnly, no snapshot", () => {
  it.each([
    ["ad", "adGroupAds", { adGroup: `customers/${CID}/adGroups/1`, ad: { name: "A" } }],
    [
      "keyword",
      "adGroupCriteria",
      { adGroup: `customers/${CID}/adGroups/1`, keyword: { text: "k", matchType: "EXACT" } },
    ],
    ["asset", "assets", { name: "Asset", youtubeVideoAsset: { youtubeVideoId: "abc" } }],
  ])(
    "create %s dry_run → validateOnly create, wouldSucceed true",
    async (entityType, coll, data) => {
      const out = await createEntityLogic(
        CreateEntityInputSchema.parse({ entityType, customerId: CID, data, dry_run: true }),
        ctx,
        sdk
      );
      const [req] = mutates();
      expect(mutates()).toHaveLength(1);
      expect(req?.url).toBe(`${API}/customers/${CID}/${coll}:mutate`);
      expect(req?.body).toEqual({ operations: [{ create: data }], validateOnly: true });
      expect(out.dryRun).toMatchObject({
        wouldSucceed: true,
        validationSource: "native_validator",
        expectedStateSource: "none",
      });
      expect(out.dryRun?.expectedPostState).toBeUndefined();
      expect(out.dispatchedCapability).toEqual({ operation: "create", canonicalEntityKind: null });
    }
  );

  it("create ad dry_run reports Google's rejection as a validation error", async () => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      status: 400,
      response: REQUIRED_FIELD_400,
    });
    const out = await createEntityLogic(
      CreateEntityInputSchema.parse({
        entityType: "ad",
        customerId: CID,
        data: { adGroup: `customers/${CID}/adGroups/1`, ad: { name: "A" } },
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(out.dryRun?.wouldSucceed).toBe(false);
    // One error per GoogleAdsError, naming the field Google points at.
    expect(out.dryRun?.validationErrors).toEqual([
      {
        code: "GOOGLE_ADS_VALIDATION",
        message:
          "[fieldError=REQUIRED] The required field was not present. (at operations[0].create.ad.display_url)",
        field: "data.ad.displayUrl",
      },
    ]);
  });

  it("gads_validate_entity puts Google's field path in issues[].field", async () => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroupAds:mutate`,
      status: 400,
      response: REQUIRED_FIELD_400,
    });
    const out = await validateEntityLogic(
      ValidateEntityInputSchema.parse({
        entityType: "ad",
        customerId: CID,
        mode: "create",
        data: { adGroup: `customers/${CID}/adGroups/1`, ad: { name: "A" } },
      }),
      ctx,
      sdk
    );
    expect(out.valid).toBe(false);
    expect(out.issues).toEqual([
      {
        field: "ad.display_url",
        code: "custom",
        message:
          "[fieldError=REQUIRED] The required field was not present. (at operations[0].create.ad.display_url)",
        severity: "error",
      },
    ]);
  });

  it.each([
    ["ad", "adGroupAds", "1~2"],
    ["keyword", "adGroupCriteria", "1~3"],
  ])("update %s dry_run → validateOnly update, no snapshot", async (entityType, coll, id) => {
    const out = await updateEntityLogic(
      UpdateEntityInputSchema.parse({
        entityType,
        customerId: CID,
        entityId: id,
        data: { status: "PAUSED" },
        updateMask: "status",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    const [req] = mutates();
    expect(mutates()).toHaveLength(1);
    expect(req?.url).toBe(`${API}/customers/${CID}/${coll}:mutate`);
    expect(req?.body).toEqual({
      operations: [
        {
          update: { status: "PAUSED", resourceName: `customers/${CID}/${coll}/${id}` },
          updateMask: "status",
        },
      ],
      validateOnly: true,
    });
    expect(out.dryRun).toMatchObject({ wouldSucceed: true, expectedStateSource: "none" });
  });

  it("remove ad dry_run → validateOnly remove, no snapshot", async () => {
    const out = await removeEntityLogic(
      RemoveEntityInputSchema.parse({
        entityType: "ad",
        customerId: CID,
        entityId: "1~2",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    const [req] = mutates();
    expect(mutates()).toHaveLength(1);
    expect(req?.body).toEqual({
      operations: [{ remove: `customers/${CID}/adGroupAds/1~2` }],
      validateOnly: true,
    });
    expect(out.dryRun).toMatchObject({ wouldSucceed: true, expectedStateSource: "none" });
  });
});
