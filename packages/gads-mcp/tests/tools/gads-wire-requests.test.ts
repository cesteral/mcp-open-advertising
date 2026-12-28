// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Wire-request assertions for every gads-mcp tool that issues a non-GET
 * upstream request (#236). Each test calls the REAL tool logic over REAL
 * session services (GAdsService, GAdsHttpClient, the refresh-token adapter and
 * a real `RateLimiter`), with only `globalThis.fetch` stubbed, and asserts the
 * full request: HTTP method, URL and the exact JSON body.
 *
 * Expected shapes come from Google's Discovery document, fetched 2026-09-30:
 *   https://googleads.googleapis.com/$discovery/rest?version=v26
 *   revision 20261110 (re-checked on the moves from v23 to v25 and v25 to v26), rootUrl `https://googleads.googleapis.com/`.
 * Schema names below drop the `GoogleAdsGoogleadsV26` prefix (the same
 * convention as `tests/fixtures/google-ads-discovery-extract.json`).
 * Every `:mutate` method is `httpMethod: POST`, path
 * `v26/customers/{+customerId}/<collection>:mutate`, request
 * `Services__Mutate<Collection>Request` = { operations[], partialFailure,
 * validateOnly, responseContentType }, each operation one of
 * `create` / `update` (+ `updateMask`, format `google-fieldmask`) / `remove`
 * (a resource-name string).
 *
 * The `login-customer-id` request header is not described by the Discovery
 * document, so that assertion is `basis: unverified (code-only)`. No
 * `developer-token` header is sent. basis: Google Ads API, "Developer token"
 * (https://developers.google.com/google-ads/api/docs/api-policy/developer-token):
 * developer tokens were sunset on 2026-09-09; sending one "is optional and
 * ignored by the API servers", and a future major version will reject it.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeOutcomeOf } from "@cesteral/shared";
import { mcpConfig } from "../../src/config/index.js";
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
  duplicateEntityLogic,
  DuplicateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import {
  bulkMutateLogic,
  BulkMutateInputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-mutate.tool.js";
import {
  bulkCreateEntitiesLogic,
  BulkCreateEntitiesInputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import {
  bulkUpdateStatusLogic,
  BulkUpdateStatusInputSchema,
  BulkUpdateStatusOutputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import {
  adjustBidsLogic,
  AdjustBidsOutputSchema,
  AdjustBidsInputSchema,
} from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import {
  validateEntityLogic,
  ValidateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/validate-entity.tool.js";
import {
  uploadImageLogic,
  UploadImageInputSchema,
} from "../../src/mcp-server/tools/definitions/upload-image.tool.js";
import {
  uploadVideoLogic,
  UploadVideoInputSchema,
} from "../../src/mcp-server/tools/definitions/upload-video.tool.js";
import {
  gaqlSearchLogic,
  GAQLSearchInputSchema,
} from "../../src/mcp-server/tools/definitions/gaql-search.tool.js";
import {
  getEntityLogic,
  GetEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GADS_HOST,
  GOOGLE_TOKEN_URL,
  TEST_ACCESS_TOKEN,
  TEST_CREDENTIALS,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

/** Discovery rootUrl `https://googleads.googleapis.com/` + path prefix `v26/`. */
const API = "https://googleads.googleapis.com/v26";
const CID = "1234567890";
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

/** Every request to the Google Ads API host (OAuth exchange excluded). */
function apiRequests(): WireRequest[] {
  return stub.to(GADS_HOST);
}

/** `:mutate` requests that would execute (i.e. not `validateOnly`). */
function executingMutates(): WireRequest[] {
  return apiRequests().filter(
    (r) =>
      r.path.endsWith(":mutate") && (r.body as { validateOnly?: boolean })?.validateOnly !== true
  );
}

function onlyExecutingMutate(): WireRequest {
  const writes = executingMutates();
  expect(writes).toHaveLength(1);
  return writes[0]!;
}

function searches(): WireRequest[] {
  return apiRequests().filter((r) => r.path.endsWith("/googleAds:search"));
}

/**
 * basis: Authorization is the OAuth2 bearer from the refresh exchange;
 * `login-customer-id` header name — unverified (code-only); no
 * `developer-token` header (sunset 2026-09-09) — see the file header.
 */
function expectGAdsHeaders(req: WireRequest) {
  expect(req.headers["authorization"]).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
  expect(req.headers).not.toHaveProperty("developer-token");
  expect(req.headers["login-customer-id"]).toBe(TEST_CREDENTIALS.loginCustomerId);
  expect(req.headers["content-type"]).toBe("application/json");
}

/** Every Google Ads call drew one token from the REAL limiter's `gads:{customerId}` bucket. */
function expectOneTokenPerApiCall() {
  expect(session.rateLimiter.getRemainingTokens(`gads:${CID}`)).toBe(
    mcpConfig.gadsRateLimitPerMinute - apiRequests().length
  );
}

const CURRENCY_QUERY = "SELECT customer.currency_code FROM customer";

/**
 * Answer `googleAds:search` with `results`, except the snapshot currency read,
 * which gets the customer's `currencyCode`.
 */
function routeSearch(results: unknown[], currencyCode = "USD") {
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: `/v26/customers/${CID}/googleAds:search`,
    response: (req: WireRequest) =>
      (req.body as { query?: string })?.query === CURRENCY_QUERY
        ? { results: [{ customer: { resourceName: `customers/${CID}`, currencyCode } }] }
        : { results },
  });
}

function currencyReads(): WireRequest[] {
  return searches().filter((r) => (r.body as { query?: string })?.query === CURRENCY_QUERY);
}

function routeMutate(collection: string, response: unknown) {
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: `/v26/customers/${CID}/${collection}:mutate`,
    response,
  });
}

describe("OAuth: the real refresh-token adapter exchanges before the API call", () => {
  it("POSTs grant_type=refresh_token to Google's token endpoint", async () => {
    await gaqlSearchLogic(
      GAQLSearchInputSchema.parse({ customerId: CID, query: "SELECT campaign.id FROM campaign" }),
      ctx,
      sdk
    );
    const token = stub.requests.find((r) => r.url === GOOGLE_TOKEN_URL);
    expect(token?.method).toBe("POST");
    // basis: Google OAuth 2.0 refresh flow (RFC 6749 §6 form parameters).
    const form = new URLSearchParams(String(token?.body));
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe(TEST_CREDENTIALS.refreshToken);
    expect(form.get("client_id")).toBe(TEST_CREDENTIALS.clientId);
  });
});

describe("gads_create_entity → customers.<collection>.mutate (create)", () => {
  it("campaign → POST …/campaigns:mutate { operations: [{ create }] }", async () => {
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/555` }] });
    routeSearch([{ campaign: { id: "555", name: "Autumn", status: "PAUSED" } }]);
    const data = {
      name: "Autumn",
      status: "PAUSED",
      advertisingChannelType: "SEARCH",
      campaignBudget: `customers/${CID}/campaignBudgets/444`,
      manualCpc: {},
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    };

    const out = await createEntityLogic(
      CreateEntityInputSchema.parse({ entityType: "campaign", customerId: CID, data }),
      ctx,
      sdk
    );

    const req = onlyExecutingMutate();
    // basis: discovery `customers.campaigns.mutate` — httpMethod POST, path
    // `v26/customers/{+customerId}/campaigns:mutate`; request
    // `Services__MutateCampaignsRequest.operations[]` of `Services__CampaignOperation`,
    // whose `create` is a `Resources__Campaign` ("No resource name is expected").
    // Field names/enums from `Resources__Campaign`: name, status (PAUSED),
    // advertisingChannelType (SEARCH), campaignBudget ("resource name of the
    // campaign budget"), manualCpc ($ref Common__ManualCpc), containsEuPoliticalAdvertising.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({ operations: [{ create: data }] });
    // The created id is read back from `Services__MutateCampaignResult.resourceName`.
    expect(out.after?.platformEntityId).toBe("555");
    expectOneTokenPerApiCall();
  });

  it("campaignBudget → POST …/campaignBudgets:mutate", async () => {
    routeMutate("campaignBudgets", {
      results: [{ resourceName: `customers/${CID}/campaignBudgets/444` }],
    });
    const data = { name: "Autumn budget", amountMicros: "50000000", deliveryMethod: "STANDARD" };

    await createEntityLogic(
      CreateEntityInputSchema.parse({ entityType: "campaignBudget", customerId: CID, data }),
      ctx,
      sdk
    );

    const req = onlyExecutingMutate();
    // basis: discovery `customers.campaignBudgets.mutate` — POST
    // `v26/customers/{+customerId}/campaignBudgets:mutate`; `Resources__CampaignBudget`
    // amountMicros (int64 → JSON string), deliveryMethod enum STANDARD.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/campaignBudgets:mutate`);
    expect(req.body).toEqual({ operations: [{ create: data }] });
  });

  it("dry_run sends only a validateOnly mutate — nothing executes", async () => {
    const data = { name: "Autumn", status: "PAUSED", advertisingChannelType: "SEARCH" };
    const out = await createEntityLogic(
      CreateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        data,
        dry_run: true,
      }),
      ctx,
      sdk
    );

    expect(executingMutates()).toHaveLength(0);
    const [validate] = apiRequests();
    // basis: `Services__MutateCampaignsRequest.validateOnly` — "If true, the
    // request is validated but not executed."
    expect(validate?.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    expect(validate?.body).toEqual({ operations: [{ create: data }], validateOnly: true });
    expect(out.dryRun?.wouldSucceed).toBe(true);
  });
});

describe("gads_update_entity → customers.<collection>.mutate (update + updateMask)", () => {
  it("adGroup → POST …/adGroups:mutate { operations: [{ update: { resourceName, … }, updateMask }] }", async () => {
    routeMutate("adGroups", { results: [{ resourceName: `customers/${CID}/adGroups/777` }] });
    routeSearch([{ adGroup: { id: "777", name: "AG", status: "ENABLED" } }]);

    await updateEntityLogic(
      UpdateEntityInputSchema.parse({
        entityType: "adGroup",
        customerId: CID,
        entityId: "777",
        data: { status: "PAUSED", name: "AG renamed" },
        updateMask: "status,name",
      }),
      ctx,
      sdk
    );

    const req = onlyExecutingMutate();
    // basis: discovery `customers.adGroups.mutate` — POST
    // `v26/customers/{+customerId}/adGroups:mutate`; `Services__AdGroupOperation`
    // `update` ("expected to have a valid resource name") + `updateMask`
    // (format google-fieldmask → proto3 JSON: comma-separated lowerCamelCase
    // paths). `Resources__AdGroup.resourceName` has the form
    // `customers/{customer_id}/adGroups/{ad_group_id}`.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroups:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({
      operations: [
        {
          update: {
            status: "PAUSED",
            name: "AG renamed",
            resourceName: `customers/${CID}/adGroups/777`,
          },
          updateMask: "status,name",
        },
      ],
    });
    // before + after snapshot reads bracket the write, plus one currency read
    // for both snapshots.
    expect(searches()).toHaveLength(3);
    expect(currencyReads()).toHaveLength(1);
    expectOneTokenPerApiCall();
  });

  it("campaignBudget snapshots are in the customer's currency and its minor units", async () => {
    routeMutate("campaignBudgets", {
      results: [{ resourceName: `customers/${CID}/campaignBudgets/999` }],
    });
    routeSearch([{ campaignBudget: { id: "999", name: "B", amountMicros: "1500000000" } }], "JPY");

    const out = await updateEntityLogic(
      UpdateEntityInputSchema.parse({
        entityType: "campaignBudget",
        customerId: CID,
        entityId: "999",
        data: { amountMicros: "2000000000" },
        updateMask: "amountMicros",
      }),
      ctx,
      sdk
    );

    // basis: discovery `Resources__Customer.currencyCode` ("Immutable. The
    // currency in which the account operates", ISO 4217), read once with GAQL;
    // `Resources__CampaignBudget.amountMicros` ("Amount is specified in micros",
    // one millionth of the account currency). JPY has no minor unit, so
    // 1,500,000,000 micros is ¥1,500 = 1,500 minor units, not 150,000 "cents".
    const [read] = currencyReads();
    expect(read!.method).toBe("POST");
    expect(read!.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    expectGAdsHeaders(read!);
    expect(read!.body).toEqual({ query: CURRENCY_QUERY });
    expect(currencyReads()).toHaveLength(1);
    expect(out.before?.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
    expect(out.after?.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
    expectOneTokenPerApiCall();
  });

  it("dry_run sends a validateOnly update and executes nothing", async () => {
    routeSearch([{ adGroup: { id: "777", name: "AG", status: "ENABLED" } }]);
    await updateEntityLogic(
      UpdateEntityInputSchema.parse({
        entityType: "adGroup",
        customerId: CID,
        entityId: "777",
        data: { status: "PAUSED" },
        updateMask: "status",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(executingMutates()).toHaveLength(0);
    const validate = apiRequests().find((r) => r.path.endsWith(":mutate"));
    // basis: `Services__MutateAdGroupsRequest.validateOnly`.
    expect(validate?.body).toEqual({
      operations: [
        {
          update: { status: "PAUSED", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "status",
        },
      ],
      validateOnly: true,
    });
  });
});

describe("gads_remove_entity → customers.<collection>.mutate (remove)", () => {
  it("campaign → POST …/campaigns:mutate { operations: [{ remove: resourceName }] }", async () => {
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/888` }] });
    routeSearch([{ campaign: { id: "888", name: "Old", status: "REMOVED" } }]);

    const out = await removeEntityLogic(
      RemoveEntityInputSchema.parse({ entityType: "campaign", customerId: CID, entityId: "888" }),
      ctx,
      sdk
    );

    const req = onlyExecutingMutate();
    // basis: discovery `Services__CampaignOperation.remove` — "A resource name
    // for the removed campaign is expected, in this format:
    // `customers/{customer_id}/campaigns/{campaign_id}`".
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({ operations: [{ remove: `customers/${CID}/campaigns/888` }] });
    expect(out.confirmed).toBe(true);
    expect(sdk.elicitInput).toHaveBeenCalledTimes(1);
  });

  it("keyword → composite resource name adGroupCriteria/{adGroupId}~{criterionId}", async () => {
    await removeEntityLogic(
      RemoveEntityInputSchema.parse({
        entityType: "keyword",
        customerId: CID,
        entityId: "777~999",
      }),
      ctx,
      sdk
    );
    const req = onlyExecutingMutate();
    // basis: discovery `customers.adGroupCriteria.mutate` (POST
    // `…/adGroupCriteria:mutate`); `Services__AdGroupCriterionOperation.remove`
    // format `customers/{customer_id}/adGroupCriteria/{ad_group_id}~{criterion_id}`.
    expect(req.url).toBe(`${API}/customers/${CID}/adGroupCriteria:mutate`);
    expect(req.body).toEqual({
      operations: [{ remove: `customers/${CID}/adGroupCriteria/777~999` }],
    });
  });

  it("sends nothing when the confirmation is declined", async () => {
    sdk.elicitInput.mockResolvedValueOnce({ action: "decline" });
    const out = await removeEntityLogic(
      RemoveEntityInputSchema.parse({ entityType: "campaign", customerId: CID, entityId: "888" }),
      ctx,
      sdk
    );
    expect(out.confirmed).toBe(false);
    expect(apiRequests()).toHaveLength(0);
  });

  it("dry_run sends only a validateOnly remove, with no confirmation prompt", async () => {
    routeSearch([{ campaign: { id: "888", name: "Old", status: "ENABLED" } }]);
    await removeEntityLogic(
      RemoveEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "888",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(sdk.elicitInput).not.toHaveBeenCalled();
    expect(executingMutates()).toHaveLength(0);
    const validate = apiRequests().find((r) => r.path.endsWith(":mutate"));
    expect(validate?.body).toEqual({
      operations: [{ remove: `customers/${CID}/campaigns/888` }],
      validateOnly: true,
    });
  });
});

describe("gads_duplicate_entity → googleAds.search then campaigns.mutate (create)", () => {
  const SOURCE = {
    resourceName: `customers/${CID}/campaigns/321`,
    id: "321",
    name: "Source",
    status: "PAUSED",
    advertisingChannelType: "SEARCH",
    // Far-future dates, so the copy keeps them whatever today is.
    startDateTime: "2099-10-01 00:00:00",
    endDateTime: "2099-12-31 23:59:59",
    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    campaignBudget: `customers/${CID}/campaignBudgets/444`,
    // `biddingStrategyType` is output only; the scheme is `Common__TargetCpa`
    // (targetCpaMicros int64 → JSON string).
    biddingStrategyType: "TARGET_CPA",
    targetCpa: { targetCpaMicros: "2500000" },
  };

  it("creates the copy without the server-assigned id / resourceName", async () => {
    routeSearch([{ campaign: SOURCE }]);
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/322` }] });

    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        options: { name: "Source (copy)" },
      }),
      ctx,
      sdk
    );

    // The source read: `customers.googleAds.search` — POST, body is a
    // `Services__SearchGoogleAdsRequest` carrying only `query` (no `pageSize`:
    // "Google Ads API returns a PAGE_SIZE_NOT_SUPPORTED error if this field is set").
    const [read] = searches();
    expect(read?.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    expect(Object.keys(read?.body as object)).toEqual(["query"]);
    expect((read?.body as { query: string }).query).toMatch(
      /FROM campaign WHERE campaign\.id = 321\b/
    );
    // basis: unverified (code-only) — GAQL selectability of these fields;
    // names are the snake_case of the Discovery `Resources__Campaign` properties.
    expect((read?.body as { query: string }).query).toMatch(
      /campaign\.bidding_strategy_type, campaign\.bidding_strategy, .*campaign\.target_cpa\.target_cpa_micros/
    );

    const req = onlyExecutingMutate();
    // basis: `Services__CampaignOperation.create` — "No resource name is
    // expected for the new campaign"; `Resources__Campaign.id` is "Output only".
    // Every other key is a writable `Resources__Campaign` field (startDateTime /
    // endDateTime "yyyy-MM-dd HH:mm:ss", containsEuPoliticalAdvertising enum).
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    expect(req.body).toEqual({
      operations: [
        {
          create: {
            name: "Source (copy)",
            status: "PAUSED",
            advertisingChannelType: "SEARCH",
            containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
            campaignBudget: `customers/${CID}/campaignBudgets/444`,
            // basis: `Resources__Campaign.targetCpa` ("Standard Target CPA
            // bidding strategy"); `biddingStrategyType` is "Output only" and not sent.
            targetCpa: { targetCpaMicros: "2500000" },
            startDateTime: "2099-10-01 00:00:00",
            endDateTime: "2099-12-31 23:59:59",
          },
        },
      ],
    });
    expectOneTokenPerApiCall();
  });

  it("an ENABLED source is copied with status PAUSED, overriding options.status", async () => {
    routeSearch([{ campaign: { ...SOURCE, status: "ENABLED" } }]);
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/323` }] });

    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        options: { status: "ENABLED" },
      }),
      ctx,
      sdk
    );

    // basis: `Resources__Campaign.status` (CampaignStatus: ENABLED | PAUSED |
    // REMOVED) — "When a new campaign is added, the status defaults to ENABLED",
    // so the copy's PAUSED status must be sent explicitly.
    const req = onlyExecutingMutate();
    const create = (req.body as { operations: Array<{ create: Record<string, unknown> }> })
      .operations[0]?.create;
    expect(create?.status).toBe("PAUSED");
    expectOneTokenPerApiCall();
  });

  it("omits a past start and reports it; refuses a past end with nothing created", async () => {
    routeSearch([{ campaign: { ...SOURCE, startDateTime: "2001-01-01 00:00:00" } }]);
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/324` }] });
    const result = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
      }),
      ctx,
      sdk
    );
    const create = (
      onlyExecutingMutate().body as { operations: Array<{ create: Record<string, unknown> }> }
    ).operations[0]?.create;
    expect(create).not.toHaveProperty("startDateTime");
    expect(result.copyAdjustments?.[0]).toMatch(/startDateTime omitted/);

    // Later routes take precedence: the next read returns an ended source.
    const mutatesBefore = executingMutates().length;
    routeSearch([{ campaign: { ...SOURCE, endDateTime: "2001-12-31 23:59:59" } }]);
    await expect(
      duplicateEntityLogic(
        DuplicateEntityInputSchema.parse({
          entityType: "campaign",
          customerId: CID,
          entityId: "321",
        }),
        ctx,
        sdk
      )
    ).rejects.toThrow(/may already have passed/);
    expect(executingMutates()).toHaveLength(mutatesBefore);
  });

  it("dry_run reads the source and sends only a validateOnly create", async () => {
    routeSearch([{ campaign: SOURCE }]);
    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(executingMutates()).toHaveLength(0);
    const validate = apiRequests().find((r) => r.path.endsWith(":mutate"));
    expect((validate?.body as { validateOnly?: boolean }).validateOnly).toBe(true);
  });
});

describe("gads_duplicate_entity → the copy's own budget when the source's is not shared", () => {
  const SOURCE = {
    resourceName: `customers/${CID}/campaigns/321`,
    id: "321",
    name: "Source",
    status: "PAUSED",
    advertisingChannelType: "SEARCH",
    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    campaignBudget: `customers/${CID}/campaignBudgets/444`,
    biddingStrategyType: "MANUAL_CPC",
    manualCpc: {},
  };
  /** The attributed `campaign_budget` the duplicate read selects beside the campaign. */
  const BUDGET = {
    resourceName: `customers/${CID}/campaignBudgets/444`,
    amountMicros: "10000000",
    period: "DAILY",
    deliveryMethod: "STANDARD",
    type: "STANDARD",
    explicitlyShared: false,
  };
  const TEMP_BUDGET = `customers/${CID}/campaignBudgets/-1`;

  function routeGoogleAdsMutate(response: unknown, status?: number) {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/googleAds:mutate`,
      response,
      ...(status ? { status } : {}),
    });
  }

  const ATOMIC_OK = {
    mutateOperationResponses: [
      { campaignBudgetResult: { resourceName: `customers/${CID}/campaignBudgets/445` } },
      { campaignResult: { resourceName: `customers/${CID}/campaigns/322` } },
    ],
  };

  it("creates a new budget and the copy in one atomic googleAds:mutate", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: BUDGET }]);
    routeGoogleAdsMutate(ATOMIC_OK);

    const result = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        options: { name: "Source (copy)" },
      }),
      ctx,
      sdk
    );

    // basis: Google Ads API v26 field reference
    // (https://developers.google.com/google-ads/api/fields/v26/campaign_budget):
    // `campaign_budget.explicitly_shared`, `.delivery_method`, `.type` are
    // selectable with `campaign`.
    const [read] = searches();
    expect((read?.body as { query: string }).query).toMatch(
      /campaign_budget\.explicitly_shared, campaign_budget\.delivery_method, campaign_budget\.type FROM campaign /
    );

    const req = onlyExecutingMutate();
    expectGAdsHeaders(req);
    // basis: Google Ads API v26 Discovery (revision 20261208),
    // `customers.googleAds.mutate` — POST `v26/customers/{+customerId}/googleAds:mutate`;
    // "you can atomically create a campaign and a campaign budget"; a temp
    // resource name puts "a negative number in the part of the name that the
    // server would normally allocate", and "Resources must be created with a
    // temp name before the name can be reused", so the budget comes first.
    // `Services__MutateGoogleAdsRequest.partialFailure` defaults to false (one
    // transaction), so it is not sent. `Resources__CampaignBudget.explicitlyShared`
    // "Defaults to true if unspecified in a create operation", so false is
    // sent; `name` is omitted: "Campaign budgets that are not explicitly
    // shared derive their name from the attached campaign's name".
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/googleAds:mutate`);
    expect(req.body).toEqual({
      mutateOperations: [
        {
          campaignBudgetOperation: {
            create: {
              explicitlyShared: false,
              amountMicros: "10000000",
              period: "DAILY",
              deliveryMethod: "STANDARD",
              type: "STANDARD",
              resourceName: TEMP_BUDGET,
            },
          },
        },
        {
          campaignOperation: {
            create: {
              name: "Source (copy)",
              status: "PAUSED",
              advertisingChannelType: "SEARCH",
              containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
              campaignBudget: TEMP_BUDGET,
              manualCpc: {},
            },
          },
        },
      ],
    });
    expect(executingMutates().filter((r) => r.path.endsWith("/campaigns:mutate"))).toHaveLength(0);
    expect(result.writeOutcome?.state).toBe("applied");
    expect(result.copyAdjustments).toEqual([
      expect.stringMatching(/^campaignBudget: the source's budget is not explicitly shared/),
    ]);
    // The copy is re-read by the campaign id from `campaignResult`.
    expect(
      searches().some((r) => /WHERE campaign\.id = 322\b/.test((r.body as { query: string }).query))
    ).toBe(true);
    expect(result.after?.budget.daily).toEqual({ amountMinor: 1000, currency: "USD" });
  });

  it("a CUSTOM_PERIOD budget is copied as totalAmountMicros only", async () => {
    routeSearch([
      {
        campaign: SOURCE,
        campaignBudget: {
          ...BUDGET,
          amountMicros: undefined,
          period: "CUSTOM_PERIOD",
          totalAmountMicros: "500000000",
        },
      },
    ]);
    routeGoogleAdsMutate(ATOMIC_OK);
    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
      }),
      ctx,
      sdk
    );
    // basis: `Resources__CampaignBudget.totalAmountMicros` — "used *only* when
    // the CampaignBudget `period` is set to `CUSTOM_PERIOD`"; "mutually
    // exclusive with 'amount_micros'".
    const body = onlyExecutingMutate().body as {
      mutateOperations: Array<{ campaignBudgetOperation?: { create: Record<string, unknown> } }>;
    };
    expect(body.mutateOperations[0]?.campaignBudgetOperation?.create).toEqual({
      explicitlyShared: false,
      totalAmountMicros: "500000000",
      period: "CUSTOM_PERIOD",
      deliveryMethod: "STANDARD",
      type: "STANDARD",
      resourceName: TEMP_BUDGET,
    });
  });

  it("an explicitly shared budget is reused through campaigns:mutate", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: { ...BUDGET, explicitlyShared: true } }]);
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/322` }] });
    const result = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
      }),
      ctx,
      sdk
    );
    // basis: `Resources__CampaignBudget.explicitlyShared` — "If true, the
    // budget was created with the purpose of sharing across one or more campaigns."
    const req = onlyExecutingMutate();
    expect(req.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    const create = (req.body as { operations: Array<{ create: Record<string, unknown> }> })
      .operations[0]?.create;
    expect(create?.campaignBudget).toBe(`customers/${CID}/campaignBudgets/444`);
    expect(result.copyAdjustments).toBeUndefined();
  });

  it("a budget named in options is the caller's, whatever the source's", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: BUDGET }]);
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/322` }] });
    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        options: { campaignBudget: `customers/${CID}/campaignBudgets/555` },
      }),
      ctx,
      sdk
    );
    // basis: `Services__CampaignOperation.create` with `Resources__Campaign.campaignBudget`
    // ("The resource name of the campaign budget of the campaign").
    const req = onlyExecutingMutate();
    expect(req.url).toBe(`${API}/customers/${CID}/campaigns:mutate`);
    const create = (req.body as { operations: Array<{ create: Record<string, unknown> }> })
      .operations[0]?.create;
    expect(create?.campaignBudget).toBe(`customers/${CID}/campaignBudgets/555`);
  });

  it("a refused atomic mutate is refused as a whole: nothing else is sent", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: BUDGET }]);
    routeGoogleAdsMutate(
      {
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
              errors: [
                {
                  errorCode: { campaignError: "DUPLICATE_CAMPAIGN_NAME" },
                  message: "Campaign name is already assigned to another campaign.",
                  location: {
                    fieldPathElements: [
                      { fieldName: "mutate_operations", index: 1 },
                      { fieldName: "campaign_operation" },
                      { fieldName: "create" },
                      { fieldName: "name" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
      400
    );
    // basis: `Services__MutateGoogleAdsRequest.partialFailure` — "If false,
    // all operations will be carried out in one transaction if and only if
    // they are all valid", so the new budget was not created either.
    const err = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
      }),
      ctx,
      sdk
    ).catch((e: unknown) => e);
    expect(writeOutcomeOf(err)?.state).toBe("refused");
    expect(executingMutates()).toHaveLength(1);
  });

  it("dry_run validates budget + copy in one validateOnly googleAds:mutate", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: BUDGET }]);
    routeGoogleAdsMutate({});
    const result = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(executingMutates()).toHaveLength(0);
    const validates = apiRequests().filter((r) => r.path.endsWith(":mutate"));
    expect(validates).toHaveLength(1);
    // basis: `Services__MutateGoogleAdsRequest.validateOnly` — "If true, the
    // request is validated but not executed."
    expect(validates[0]?.url).toBe(`${API}/customers/${CID}/googleAds:mutate`);
    expect((validates[0]?.body as { validateOnly?: boolean }).validateOnly).toBe(true);
    expect((validates[0]?.body as { mutateOperations: unknown[] }).mutateOperations).toHaveLength(
      2
    );
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(result.dryRun?.validationSource).toBe("native_validator");
    // The expected post-state carries the source budget's amount, in minor units.
    expect(result.dryRun?.expectedPostState?.budget.daily).toEqual({
      amountMinor: 1000,
      currency: "USD",
    });
    expect(result.copyAdjustments?.[0]).toMatch(/^campaignBudget:/);
  });

  it("dry_run reports a validateOnly rejection with the failing campaign field", async () => {
    routeSearch([{ campaign: SOURCE, campaignBudget: BUDGET }]);
    routeGoogleAdsMutate(
      {
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
              errors: [
                {
                  errorCode: { campaignBudgetError: "NON_MULTIPLE_OF_MINIMUM_CURRENCY_UNIT" },
                  message: "The budget amount is not a multiple of the minimum unit.",
                  location: {
                    fieldPathElements: [
                      { fieldName: "mutate_operations", index: 0 },
                      { fieldName: "campaign_budget_operation" },
                      { fieldName: "create" },
                      { fieldName: "amount_micros" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
      400
    );
    const result = await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "321",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.field).toBe("data.campaignBudget.amountMicros");
  });
});

describe("gads_bulk_mutate → customers.<collection>.mutate (mixed operations)", () => {
  const operations = [
    { create: { name: "New AG", campaign: `customers/${CID}/campaigns/555`, status: "PAUSED" } },
    {
      update: { resourceName: `customers/${CID}/adGroups/777`, cpcBidMicros: "2000000" },
      updateMask: "cpcBidMicros",
    },
    { remove: `customers/${CID}/adGroups/778` },
  ];

  it("partialFailure: true → { operations, partialFailure: true }", async () => {
    routeMutate("adGroups", { results: [{ resourceName: "a" }, { resourceName: "b" }, {}] });
    await bulkMutateLogic(
      BulkMutateInputSchema.parse({
        entityType: "adGroup",
        customerId: CID,
        operations,
        partialFailure: true,
      }),
      ctx,
      sdk
    );
    const req = onlyExecutingMutate();
    // basis: discovery `Services__MutateAdGroupsRequest` — operations[] of
    // `Services__AdGroupOperation` (create | update+updateMask | remove), and
    // `partialFailure` ("If true, successful operations will be carried out and
    // invalid operations will return errors").
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroups:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({ operations, partialFailure: true });
    expectOneTokenPerApiCall();
  });

  it("default (atomic) omits partialFailure — the API default is false", async () => {
    await bulkMutateLogic(
      BulkMutateInputSchema.parse({ entityType: "adGroup", customerId: CID, operations }),
      ctx,
      sdk
    );
    // basis: `partialFailure` — "If false, all operations will be carried out in
    // one transaction if and only if they are all valid. Default is false."
    expect(onlyExecutingMutate().body).toEqual({ operations });
  });

  it("dry_run sends nothing", async () => {
    await bulkMutateLogic(
      BulkMutateInputSchema.parse({
        entityType: "adGroup",
        customerId: CID,
        operations,
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
  });
});

describe("gads_bulk_create_entities → customers.<collection>.mutate (creates, partialFailure)", () => {
  const items = [
    {
      adGroup: `customers/${CID}/adGroups/777`,
      status: "ENABLED",
      keyword: { text: "running shoes", matchType: "PHRASE" },
    },
    {
      adGroup: `customers/${CID}/adGroups/777`,
      status: "PAUSED",
      keyword: { text: "trail shoes", matchType: "EXACT" },
    },
  ];

  it("keyword → POST …/adGroupCriteria:mutate { operations: [{ create }…], partialFailure: true }", async () => {
    routeMutate("adGroupCriteria", {
      results: [
        { resourceName: `customers/${CID}/adGroupCriteria/777~1` },
        { resourceName: `customers/${CID}/adGroupCriteria/777~2` },
      ],
    });
    const out = await bulkCreateEntitiesLogic(
      BulkCreateEntitiesInputSchema.parse({ entityType: "keyword", customerId: CID, items }),
      ctx,
      sdk
    );
    const req = onlyExecutingMutate();
    // basis: discovery `customers.adGroupCriteria.mutate` — POST
    // `…/adGroupCriteria:mutate`; `Resources__AdGroupCriterion` adGroup (resource
    // name), status enum, keyword `Common__KeywordInfo` { text, matchType PHRASE|EXACT };
    // `partialFailure: true` as above.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroupCriteria:mutate`);
    expect(req.body).toEqual({
      operations: items.map((create) => ({ create })),
      partialFailure: true,
    });
    expect(out.successCount).toBe(2);
    expectOneTokenPerApiCall();
  });

  it("dry_run sends nothing", async () => {
    await bulkCreateEntitiesLogic(
      BulkCreateEntitiesInputSchema.parse({
        entityType: "keyword",
        customerId: CID,
        items,
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
  });
});

describe("gads_bulk_update_status → customers.<collection>.mutate", () => {
  it("ad PAUSED → update { resourceName adGroupAds/{adGroupId}~{adId}, status } + updateMask status", async () => {
    routeMutate("adGroupAds", {
      results: [
        { resourceName: `customers/${CID}/adGroupAds/777~1` },
        { resourceName: `customers/${CID}/adGroupAds/777~2` },
      ],
    });
    const out = await bulkUpdateStatusLogic(
      BulkUpdateStatusInputSchema.parse({
        entityType: "ad",
        customerId: CID,
        entityIds: ["777~1", "777~2"],
        status: "PAUSED",
      }),
      ctx,
      sdk
    );
    const req = onlyExecutingMutate();
    // basis: discovery `customers.adGroupAds.mutate` — POST `…/adGroupAds:mutate`;
    // `Resources__AdGroupAd.resourceName` form
    // `customers/{customer_id}/adGroupAds/{ad_group_id}~{ad_id}`, `status` enum
    // PAUSED; `Services__AdGroupAdOperation.update` + `updateMask`.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroupAds:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({
      operations: [
        {
          update: { resourceName: `customers/${CID}/adGroupAds/777~1`, status: "PAUSED" },
          updateMask: "status",
        },
        {
          update: { resourceName: `customers/${CID}/adGroupAds/777~2`, status: "PAUSED" },
          updateMask: "status",
        },
      ],
      partialFailure: true,
    });
    expect(out.successCount).toBe(2);
    expect(out.results.map((x) => x.changed)).toEqual([
      [{ field: "status", new: "PAUSED" }],
      [{ field: "status", new: "PAUSED" }],
    ]);
  });

  it("campaign REMOVED → remove operations (REMOVED is not a settable status)", async () => {
    routeMutate("campaigns", { results: [{ resourceName: `customers/${CID}/campaigns/5` }] });
    await bulkUpdateStatusLogic(
      BulkUpdateStatusInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityIds: ["5"],
        status: "REMOVED",
      }),
      ctx,
      sdk
    );
    // basis: `Services__CampaignOperation.remove` resource-name form, as above.
    expect(onlyExecutingMutate().body).toEqual({
      operations: [{ remove: `customers/${CID}/campaigns/5` }],
      partialFailure: true,
    });
  });

  it("sends nothing when the confirmation is declined", async () => {
    sdk.elicitInput.mockResolvedValueOnce({ action: "decline" });
    await bulkUpdateStatusLogic(
      BulkUpdateStatusInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityIds: ["5"],
        status: "PAUSED",
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
  });

  it("dry_run reads the statuses with one GAQL query and sends no mutate", async () => {
    // basis: GAQL `ad_group_ad` fields (https://developers.google.com/google-ads/api/fields/v26/ad_group_ad):
    // `ad_group_ad.ad.id` and `ad_group_ad.status` are selectable and filterable, and
    // `ad_group.id` is an attributed resource field; an ad id is unique only within its
    // ad group, so 888~3 below is another ad than the 777~3 asked for.
    routeSearch([
      { adGroup: { id: "777" }, adGroupAd: { ad: { id: "1" }, status: "ENABLED" } },
      { adGroup: { id: "777" }, adGroupAd: { ad: { id: "2" }, status: "PAUSED" } },
      { adGroup: { id: "888" }, adGroupAd: { ad: { id: "3" }, status: "ENABLED" } },
    ]);
    const out = await bulkUpdateStatusLogic(
      BulkUpdateStatusInputSchema.parse({
        entityType: "ad",
        customerId: CID,
        entityIds: ["777~1", "777~2", "777~3"],
        status: "PAUSED",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    const reqs = apiRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    expect(reqs[0]!.body).toMatchObject({
      query:
        "SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.status FROM ad_group_ad WHERE ad_group_ad.ad.id IN (1, 2, 3) AND ad_group.id IN (777)",
    });
    expect(out.projectedRows).toEqual([
      {
        index: 0,
        entityId: "777~1",
        projected: true,
        changed: [{ field: "status", previous: "ENABLED", new: "PAUSED" }],
      },
      { index: 1, entityId: "777~2", projected: true, changed: [] },
      {
        index: 2,
        entityId: "777~3",
        projected: true,
        error: expect.stringContaining("777~3 not found"),
      },
    ]);
    expect(out.dryRun?.wouldSucceed).toBe(false);
    expect(out.dryRun?.validationErrors).toEqual([
      expect.objectContaining({ code: "ENTITY_READ_FAILED", field: "entityIds.2" }),
    ]);
    expect(sdk.elicitInput).not.toHaveBeenCalled();
    expect(() => BulkUpdateStatusOutputSchema.parse(out)).not.toThrow();
    expectOneTokenPerApiCall();
  });
});

describe("gads_bulk_update_status dry_run with a malformed id", () => {
  it("fails that row only and still reads the others", async () => {
    routeSearch([{ campaign: { id: "5", status: "ENABLED" } }]);
    const out = await bulkUpdateStatusLogic(
      BulkUpdateStatusInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityIds: ["5", "777~1"],
        status: "PAUSED",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    // basis: GAQL `campaign.id` and `campaign.status` are selectable
    // (https://developers.google.com/google-ads/api/fields/v26/campaign).
    expect(apiRequests().map((r) => (r.body as { query: string }).query)).toEqual([
      "SELECT campaign.id, campaign.status FROM campaign WHERE campaign.id IN (5)",
    ]);
    expect(out.projectedRows).toEqual([
      {
        index: 0,
        entityId: "5",
        projected: true,
        changed: [{ field: "status", previous: "ENABLED", new: "PAUSED" }],
      },
      { index: 1, entityId: "777~1", projected: true, error: expect.stringContaining("777~1") },
    ]);
    expect(out.dryRun?.validationErrors).toEqual([
      expect.objectContaining({ code: "INVALID_ENTITY_ID", field: "entityIds.1" }),
    ]);
  });
});

describe("gads_adjust_bids → googleAds.search (read) then adGroups.mutate (update)", () => {
  it("writes only the changed bid field, masked by updateMask", async () => {
    routeSearch([{ adGroup: { id: "777", name: "AG", cpcBidMicros: "1000000" } }]);
    routeMutate("adGroups", { results: [{ resourceName: `customers/${CID}/adGroups/777` }] });

    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [{ adGroupId: "777", cpcBidMicros: "1500000" }],
      }),
      ctx,
      sdk
    );

    const req = onlyExecutingMutate();
    // basis: discovery `customers.adGroups.mutate` — POST `…/adGroups:mutate`;
    // `Resources__AdGroup.cpcBidMicros` (int64 → JSON string); updateMask
    // google-fieldmask in lowerCamelCase.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/adGroups:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({
      operations: [
        {
          update: { cpcBidMicros: "1500000", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "cpcBidMicros",
        },
      ],
    });
    expect(out.results[0]).toMatchObject({
      success: true,
      previousCpcBidMicros: "1000000",
      newCpcBidMicros: "1500000",
      changed: [{ field: "cpcBidMicros", previous: "1000000", new: "1500000" }],
    });
    // One GAQL read + one mutate, both on the REAL limiter.
    expect(searches()).toHaveLength(1);
    expectOneTokenPerApiCall();
  });

  it("sends nothing when the confirmation is declined", async () => {
    sdk.elicitInput.mockResolvedValueOnce({ action: "decline" });
    await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [{ adGroupId: "777", cpcBidMicros: "1500000" }],
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
  });

  // #526: the dry run reads current bids, then asks Google to validate.
  // basis: GAQL `ad_group` fields (https://developers.google.com/google-ads/api/fields/v26/ad_group):
  // id, name, status, cpc_bid_micros, cpm_bid_micros are selectable and `IN`
  // filters an id list; discovery `Services__MutateAdGroupsRequest.validateOnly`
  // ("the request is validated but not executed"); a rejected request answers
  // with a GoogleAdsFailure whose `location.fieldPathElements` carry the
  // operation index (https://developers.google.com/google-ads/api/docs/concepts/api-structure).
  const READ_QUERY = (ids: string) =>
    `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, ad_group.cpm_bid_micros FROM ad_group WHERE ad_group.id IN (${ids})`;

  it("dry_run: one GAQL read, then the real update operations with validateOnly: native yes", async () => {
    routeSearch([
      { adGroup: { id: "777", name: "AG 7", status: "PAUSED", cpcBidMicros: "1000000" } },
      { adGroup: { id: "888", name: "AG 8", status: "ENABLED", cpmBidMicros: "2000000" } },
    ]);
    routeMutate("adGroups", {});

    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [
          { adGroupId: "777", cpcBidMicros: "1500000" },
          { adGroupId: "888", cpmBidMicros: "3000000" },
        ],
        dry_run: true,
      }),
      ctx,
      sdk
    );

    const sent = apiRequests();
    expect(sent).toHaveLength(2);
    expect(sent[0]!.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    expect(sent[0]!.body).toMatchObject({ query: READ_QUERY("777, 888") });
    expect(sent[1]!.method).toBe("POST");
    expect(sent[1]!.url).toBe(`${API}/customers/${CID}/adGroups:mutate`);
    expectGAdsHeaders(sent[1]!);
    // The same operations the real call sends one by one (see the write test above).
    expect(sent[1]!.body).toEqual({
      operations: [
        {
          update: { cpcBidMicros: "1500000", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "cpcBidMicros",
        },
        {
          update: { cpmBidMicros: "3000000", resourceName: `customers/${CID}/adGroups/888` },
          updateMask: "cpmBidMicros",
        },
      ],
      validateOnly: true,
    });
    expect(executingMutates()).toHaveLength(0);
    expect(out.dryRun).toMatchObject({
      wouldSucceed: true,
      validationErrors: [],
      validationSource: "native_validator",
      expectedEffectSource: "symbolic",
    });
    expect(out.projectedBids).toEqual([
      {
        adGroupId: "777",
        adGroupName: "AG 7",
        adGroupStatus: "PAUSED",
        currentCpcBidMicros: "1000000",
        projectedCpcBidMicros: "1500000",
      },
      {
        adGroupId: "888",
        adGroupName: "AG 8",
        adGroupStatus: "ENABLED",
        currentCpmBidMicros: "2000000",
        projectedCpmBidMicros: "3000000",
      },
    ]);
    expect(out.projectedRows).toEqual([
      {
        index: 0,
        entityId: "777",
        projected: true,
        changed: [{ field: "cpcBidMicros", previous: "1000000", new: "1500000" }],
      },
      {
        index: 1,
        entityId: "888",
        projected: true,
        changed: [{ field: "cpmBidMicros", previous: "2000000", new: "3000000" }],
      },
    ]);
    expect(out.results).toEqual([]);
    expect(out.writeOutcome).toBeUndefined();
    expect(() => AdjustBidsOutputSchema.parse(out)).not.toThrow();
    expectOneTokenPerApiCall();
  });

  it("dry_run: rows for the same ad group project in order, each from what the earlier rows leave", async () => {
    // The write applies rows in order and each reads the ad group afresh, so a
    // CPM-only row after a CPC raise keeps the raised CPC.
    routeSearch([
      {
        adGroup: {
          id: "777",
          name: "AG 7",
          status: "PAUSED",
          cpcBidMicros: "1000000",
          cpmBidMicros: "2000000",
        },
      },
    ]);
    routeMutate("adGroups", {});

    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [
          { adGroupId: "777", cpcBidMicros: "1500000" },
          { adGroupId: "777", cpmBidMicros: "3000000" },
          { adGroupId: "777", cpcBidMicros: "2000000" },
        ],
        dry_run: true,
      }),
      ctx,
      sdk
    );

    // One read for the repeated id.
    expect(searches()[0]!.body).toMatchObject({ query: READ_QUERY("777") });
    expect(
      out.projectedBids?.map((p) => [
        p.currentCpcBidMicros,
        p.currentCpmBidMicros,
        p.projectedCpcBidMicros,
        p.projectedCpmBidMicros,
      ])
    ).toEqual([
      ["1000000", "2000000", "1500000", "2000000"],
      ["1500000", "2000000", "1500000", "3000000"],
      ["1500000", "3000000", "2000000", "3000000"],
    ]);
    expect(out.projectedRows?.map((p) => p.changed)).toEqual([
      [{ field: "cpcBidMicros", previous: "1000000", new: "1500000" }],
      [{ field: "cpmBidMicros", previous: "2000000", new: "3000000" }],
      [{ field: "cpcBidMicros", previous: "1500000", new: "2000000" }],
    ]);
    expect(out.dryRun?.validationSource).toBe("native_validator");
    // basis: MutateErrorEnum.ID_EXISTS_IN_MULTIPLE_MUTATES
    // (https://developers.google.com/google-ads/api/reference/rpc/v26/MutateErrorEnum.MutateError),
    // answered live 2026-12-11 to two updates of one ad group in one request:
    // each validateOnly request holds at most one update per ad group.
    const validations = apiRequests().filter((r) => r.path.endsWith("/adGroups:mutate"));
    expect(validations.map((r) => (r.body as { operations: unknown[] }).operations)).toEqual([
      [
        {
          update: { cpcBidMicros: "1500000", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "cpcBidMicros",
        },
      ],
      [
        {
          update: { cpmBidMicros: "3000000", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "cpmBidMicros",
        },
      ],
      [
        {
          update: { cpcBidMicros: "2000000", resourceName: `customers/${CID}/adGroups/777` },
          updateMask: "cpcBidMicros",
        },
      ],
    ]);
    for (const r of validations) expect(r.body).toMatchObject({ validateOnly: true });
    expect(executingMutates()).toHaveLength(0);
  });

  it("dry_run: repeated ad groups split into requests in order, errors keep their input rows", async () => {
    routeSearch([
      { adGroup: { id: "777", status: "PAUSED", cpcBidMicros: "1000000" } },
      { adGroup: { id: "888", status: "PAUSED", cpcBidMicros: "1000000" } },
    ]);
    // The first request (rows 0 and 1) passes; the second (row 2 only) is
    // refused at its operations[0].
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroups:mutate`,
      status: (req: WireRequest) =>
        (req.body as { operations: unknown[] }).operations.length === 1 ? 400 : 200,
      response: (req: WireRequest) =>
        (req.body as { operations: unknown[] }).operations.length === 1
          ? {
              error: {
                code: 400,
                message: "Request contains an invalid argument.",
                status: "INVALID_ARGUMENT",
                details: [
                  {
                    "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
                    errors: [
                      {
                        errorCode: { rangeError: "TOO_HIGH" },
                        message: "Too high.",
                        location: {
                          fieldPathElements: [
                            { fieldName: "operations", index: 0 },
                            { fieldName: "update" },
                            { fieldName: "cpc_bid_micros" },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            }
          : {},
    });

    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [
          { adGroupId: "777", cpcBidMicros: "1500000" },
          { adGroupId: "888", cpcBidMicros: "1500000" },
          { adGroupId: "777", cpcBidMicros: "999999999999" },
        ],
        dry_run: true,
      }),
      ctx,
      sdk
    );
    const validations = apiRequests().filter((r) => r.path.endsWith("/adGroups:mutate"));
    expect(
      validations.map((r) =>
        (r.body as { operations: Array<{ update: { resourceName: string } }> }).operations.map(
          (op) => op.update.resourceName.split("/").pop()
        )
      )
    ).toEqual([["777", "888"], ["777"]]);
    expect(out.dryRun).toMatchObject({ wouldSucceed: false, validationSource: "native_validator" });
    expect(out.dryRun?.validationErrors.map((e) => e.field)).toEqual([
      "adjustments.2.cpcBidMicros",
    ]);
  });

  it("dry_run: a GoogleAdsFailure is Google's no, each error mapped to its row", async () => {
    routeSearch([
      { adGroup: { id: "777", status: "PAUSED", cpcBidMicros: "1000000" } },
      { adGroup: { id: "888", status: "PAUSED", cpcBidMicros: "1000000" } },
    ]);
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroups:mutate`,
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
                  errorCode: { contextError: "OPERATION_NOT_PERMITTED_FOR_REMOVED_RESOURCE" },
                  message: "The operation is not allowed for removed resources.",
                  location: { fieldPathElements: [{ fieldName: "operations", index: 0 }] },
                },
                {
                  errorCode: { rangeError: "TOO_HIGH" },
                  message: "Too high.",
                  location: {
                    fieldPathElements: [
                      { fieldName: "operations", index: 1 },
                      { fieldName: "update" },
                      { fieldName: "cpc_bid_micros" },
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

    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [
          { adGroupId: "777", cpcBidMicros: "1500000" },
          { adGroupId: "888", cpcBidMicros: "999999999999" },
        ],
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(out.dryRun?.wouldSucceed).toBe(false);
    expect(out.dryRun?.validationSource).toBe("native_validator");
    expect(out.dryRun?.validationErrors.map((e) => [e.code, e.field])).toEqual([
      ["GOOGLE_ADS_VALIDATION", "adjustments.0.adGroupId"],
      ["GOOGLE_ADS_VALIDATION", "adjustments.1.cpcBidMicros"],
    ]);
    expect(out.dryRun?.validationErrors[1]!.message).toContain("rangeError=TOO_HIGH");
    expect(executingMutates()).toHaveLength(0);
  });

  it.each([
    ["not found", [], "AD_GROUP_NOT_FOUND"],
    [
      "removed",
      [{ adGroup: { id: "777", status: "REMOVED", cpcBidMicros: "1" } }],
      "AD_GROUP_REMOVED",
    ],
  ])(
    "dry_run: an ad group %s fails the dry run before Google is asked (symbolic)",
    async (_l, rows, code) => {
      routeSearch(rows);
      const out = await adjustBidsLogic(
        AdjustBidsInputSchema.parse({
          customerId: CID,
          adjustments: [{ adGroupId: "777", cpcBidMicros: "1500000" }],
          dry_run: true,
        }),
        ctx,
        sdk
      );
      expect(searches()).toHaveLength(1);
      expect(apiRequests().filter((r) => r.path.endsWith(":mutate"))).toHaveLength(0);
      expect(out.dryRun).toMatchObject({ wouldSucceed: false, validationSource: "symbolic" });
      expect(out.dryRun?.validationErrors).toEqual([
        expect.objectContaining({ code, field: "adjustments.0.adGroupId" }),
      ]);
      expect(out.projectedRows).toEqual([
        {
          index: 0,
          entityId: "777",
          projected: true,
          error: out.dryRun?.validationErrors[0]?.message,
        },
      ]);
    }
  );

  it("dry_run: a local rejection sends nothing (symbolic)", async () => {
    const out = await adjustBidsLogic(
      AdjustBidsInputSchema.parse({
        customerId: CID,
        adjustments: [{ adGroupId: "ag-1", cpmBidMicros: "1.5" }],
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(apiRequests()).toHaveLength(0);
    expect(out.dryRun?.validationSource).toBe("symbolic");
    expect(out.dryRun?.validationErrors.map((e) => e.code)).toEqual([
      "INVALID_AD_GROUP_ID",
      "INVALID_BID_MICROS",
    ]);
    expect(out.projectedBids).toBeUndefined();
    expect(out.projectedRows).toEqual([
      {
        index: 0,
        entityId: "ag-1",
        projected: true,
        error: out.dryRun?.validationErrors[0]?.message,
      },
    ]);
  });

  it.each([
    ["a bare 400", { status: 400, response: "Bad Request" }],
    ["a 500", { status: 500, response: { error: { code: 500, status: "INTERNAL" } } }],
  ])("dry_run: %s on validateOnly is no verdict, so the dry run fails", async (_l, r) => {
    routeSearch([{ adGroup: { id: "777", status: "PAUSED", cpcBidMicros: "1000000" } }]);
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/adGroups:mutate`,
      ...r,
    });
    await expect(
      adjustBidsLogic(
        AdjustBidsInputSchema.parse({
          customerId: CID,
          adjustments: [{ adGroupId: "777", cpcBidMicros: "1500000" }],
          dry_run: true,
        }),
        ctx,
        sdk
      )
    ).rejects.toThrow();
    expect(executingMutates()).toHaveLength(0);
  });
});

describe("gads_validate_entity → customers.<collection>.mutate with validateOnly", () => {
  it("create mode → { operations: [{ create }], validateOnly: true } and nothing executes", async () => {
    const data = { name: "Budget", amountMicros: "1000000" };
    const out = await validateEntityLogic(
      ValidateEntityInputSchema.parse({
        entityType: "campaignBudget",
        customerId: CID,
        mode: "create",
        data,
      }),
      ctx,
      sdk
    );
    expect(executingMutates()).toHaveLength(0);
    const [req] = apiRequests();
    // basis: discovery `customers.campaignBudgets.mutate` + request
    // `validateOnly` — "the request is validated but not executed".
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe(`${API}/customers/${CID}/campaignBudgets:mutate`);
    expect(req?.body).toEqual({ operations: [{ create: data }], validateOnly: true });
    expect(out.valid).toBe(true);
  });
});

describe("gads_upload_image → download, then assets.mutate (create ImageAsset)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  it("POSTs base64 imageAsset.data + mimeType IMAGE_PNG", async () => {
    stub.route({
      method: "GET",
      host: "cdn.example.com",
      path: "/banner.png",
      rawBody: PNG,
      contentType: "image/png",
    });
    routeMutate("assets", { results: [{ resourceName: `customers/${CID}/assets/42` }] });

    const out = await uploadImageLogic(
      UploadImageInputSchema.parse({
        customerId: CID,
        name: "Banner",
        mediaUrl: "https://cdn.example.com/banner.png",
      }),
      ctx,
      sdk
    );

    // The media download must not carry the Google bearer token to a third-party host.
    const download = stub.to("cdn.example.com");
    expect(download).toHaveLength(1);
    expect(download[0]!.headers["authorization"]).toBeUndefined();

    const req = onlyExecutingMutate();
    // basis: discovery `customers.assets.mutate` — POST
    // `v26/customers/{+customerId}/assets:mutate`; `Services__AssetOperation.create`
    // is a `Resources__Asset` { name, type enum IMAGE, imageAsset }, and
    // `Common__ImageAsset.data` is `format: byte` (base64; "This field is mutate
    // only"), `mimeType` enum IMAGE_PNG. Note the Discovery document flags
    // `Asset.type` and `Asset.imageAsset` as "Output only" while calling
    // `imageAsset.data` mutate-only — internally inconsistent; the shape matches
    // Google's own image-asset examples, so it is asserted, not reported.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/assets:mutate`);
    expectGAdsHeaders(req);
    expect(req.body).toEqual({
      operations: [
        {
          create: {
            name: "Banner",
            type: "IMAGE",
            imageAsset: { data: Buffer.from(PNG).toString("base64"), mimeType: "IMAGE_PNG" },
          },
        },
      ],
    });
    expect(out.resourceName).toBe(`customers/${CID}/assets/42`);
  });

  it("dry_run downloads nothing and sends nothing", async () => {
    await uploadImageLogic(
      UploadImageInputSchema.parse({
        customerId: CID,
        name: "Banner",
        mediaUrl: "https://cdn.example.com/banner.png",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(stub.requests).toHaveLength(0);
  });
});

describe("gads_upload_video → assets.mutate (create YouTubeVideoAsset)", () => {
  it("POSTs youtubeVideoAsset { youtubeVideoId, youtubeVideoTitle }", async () => {
    routeMutate("assets", { results: [{ resourceName: `customers/${CID}/assets/43` }] });
    await uploadVideoLogic(
      UploadVideoInputSchema.parse({
        customerId: CID,
        name: "Launch video",
        youtubeVideoId: "dQw4w9WgXcQ",
      }),
      ctx,
      sdk
    );
    const req = onlyExecutingMutate();
    // basis: discovery `customers.assets.mutate` (POST `…/assets:mutate`);
    // `Resources__Asset.youtubeVideoAsset` ("Immutable. A YouTube video asset.")
    // → `Common__YoutubeVideoAsset` { youtubeVideoId ("the 11 character string"),
    // youtubeVideoTitle }; `type` enum YOUTUBE_VIDEO.
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/customers/${CID}/assets:mutate`);
    expect(req.body).toEqual({
      operations: [
        {
          create: {
            name: "Launch video",
            type: "YOUTUBE_VIDEO",
            youtubeVideoAsset: { youtubeVideoId: "dQw4w9WgXcQ", youtubeVideoTitle: "Launch video" },
          },
        },
      ],
    });
  });

  it("dry_run sends nothing", async () => {
    await uploadVideoLogic(
      UploadVideoInputSchema.parse({
        customerId: CID,
        name: "Launch video",
        youtubeVideoId: "dQw4w9WgXcQ",
        dry_run: true,
      }),
      ctx,
      sdk
    );
    expect(stub.requests).toHaveLength(0);
  });
});

describe("reads are POSTs too: customers.googleAds.search", () => {
  it("gads_gaql_search → { query } only, then { query, pageToken } — never pageSize", async () => {
    const query = "SELECT campaign.id, campaign.name FROM campaign";
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/googleAds:search`,
      response: (req) =>
        (req.body as { pageToken?: string }).pageToken
          ? { results: [{ campaign: { id: "2" } }] }
          : { results: [{ campaign: { id: "1" } }], nextPageToken: "page-2" },
    });

    await gaqlSearchLogic(GAQLSearchInputSchema.parse({ customerId: CID, query }), ctx, sdk);

    const reqs = searches();
    // basis: discovery `customers.googleAds.search` — POST
    // `v26/customers/{+customerId}/googleAds:search`, request
    // `Services__SearchGoogleAdsRequest` { query (required), pageToken ("Use
    // the value obtained from next_page_token"), … }; `pageSize` — "Google Ads
    // API returns a PAGE_SIZE_NOT_SUPPORTED error if this field is set".
    expect(reqs[0]?.method).toBe("POST");
    expect(reqs[0]?.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    expectGAdsHeaders(reqs[0]!);
    expect(reqs[0]?.body).toEqual({ query });
    expect(reqs[1]?.body).toEqual({ query, pageToken: "page-2" });
    for (const r of reqs) expect(r.body).not.toHaveProperty("pageSize");
  });

  it("gads_get_entity → { query } selecting the entity by id", async () => {
    routeSearch([{ campaign: { id: "555", name: "C" } }]);
    await getEntityLogic(
      GetEntityInputSchema.parse({ entityType: "campaign", customerId: CID, entityId: "555" }),
      ctx,
      sdk
    );
    const [req] = searches();
    expect(req?.url).toBe(`${API}/customers/${CID}/googleAds:search`);
    // basis: `Services__SearchGoogleAdsRequest` — `query` is the only key sent.
    expect(Object.keys(req?.body as object)).toEqual(["query"]);
    // basis: unverified (code-only) — the GAQL text itself is authored here.
    expect((req?.body as { query: string }).query).toMatch(
      /^SELECT .+ FROM campaign WHERE campaign\.id = 555 LIMIT 1\b/
    );
  });
});
