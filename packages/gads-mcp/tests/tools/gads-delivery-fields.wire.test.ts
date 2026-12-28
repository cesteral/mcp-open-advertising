// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The default reads carry whether an entity serves (not only its configured
 * status), its parents' names, and whether a campaign budget is shared. The
 * duplicate read and create body, and the canonical snapshot, do not change.
 *
 * basis: Google Ads API v26 field reference,
 * https://developers.google.com/google-ads/api/fields/v26/campaign,
 * .../ad_group, .../ad_group_ad, .../ad_group_criterion and
 * .../campaign_budget: every field below is a resource field of the FROM
 * resource or of one of its attributed resources. REST answers lowerCamelCase,
 * omits fields it has no value for, and returns only what was selected.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  getEntityLogic,
  GetEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import {
  listEntitiesLogic,
  ListEntitiesInputSchema,
} from "../../src/mcp-server/tools/definitions/list-entities.tool.js";
import {
  duplicateEntityLogic,
  DuplicateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { buildListQuery } from "../../src/mcp-server/tools/utils/gaql-helpers.js";
import { buildGAdsDuplicateCopy } from "../../src/mcp-server/tools/utils/duplicate-copy.js";
import { gaqlReferenceResource } from "../../src/mcp-server/resources/definitions/gaql-reference.resource.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GADS_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const CID = "1234567890";
const ctx = { requestId: "delivery-wire" } as any;
const SEARCH = `/v26/customers/${CID}/googleAds:search`;
const CURRENCY_QUERY = "SELECT customer.currency_code FROM customer";
const END = "PARAMETERS omit_unselected_resource_names=true";

const SELECT = {
  campaign:
    "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time, campaign.contains_eu_political_advertising, campaign.campaign_budget, campaign.resource_name, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, campaign.primary_status, campaign.primary_status_reasons, campaign.bidding_strategy_type, campaign_budget.id, campaign_budget.name, campaign_budget.explicitly_shared, campaign_budget.reference_count, campaign_budget.delivery_method FROM campaign",
  adGroup:
    "SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type, ad_group.campaign, ad_group.cpc_bid_micros, ad_group.cpm_bid_micros, ad_group.resource_name, ad_group.primary_status, ad_group.primary_status_reasons, campaign.id, campaign.name, campaign.status FROM ad_group",
  ad: "SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, ad_group_ad.status, ad_group_ad.ad_group, ad_group_ad.ad.final_urls, ad_group_ad.resource_name, ad_group_ad.primary_status, ad_group_ad.primary_status_reasons, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status, ad_group.id, ad_group.name, campaign.id, campaign.name FROM ad_group_ad",
  keyword:
    "SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.ad_group, ad_group_criterion.resource_name, ad_group_criterion.primary_status, ad_group_criterion.primary_status_reasons, ad_group_criterion.negative, ad_group_criterion.effective_cpc_bid_micros, ad_group.id, ad_group.name, campaign.id, campaign.name FROM ad_group_criterion",
  campaignBudget:
    "SELECT campaign_budget.id, campaign_budget.name, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, campaign_budget.delivery_method, campaign_budget.status, campaign_budget.resource_name, campaign_budget.explicitly_shared, campaign_budget.reference_count FROM campaign_budget",
} as const;

const ID_FIELD = {
  campaign: "campaign.id",
  adGroup: "ad_group.id",
  ad: "ad_group_ad.ad.id",
  keyword: "ad_group_criterion.criterion_id",
  campaignBudget: "campaign_budget.id",
} as const;

type Row = Record<string, any>;
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** What the platform answers: the selected fields it has a value for, no others. */
function project(row: Row, query: string): Row {
  const out: Row = {};
  for (const field of /^SELECT (.+?) FROM /.exec(query)![1]!.split(", ")) {
    const path = field.split(".").map(camel);
    let from: any = row;
    for (const key of path) from = from?.[key];
    if (from === undefined) continue;
    let to = out;
    for (const key of path.slice(0, -1)) to = to[key] ??= {};
    to[path.at(-1)!] = from;
  }
  return out;
}

const campaign = {
  resourceName: `customers/${CID}/campaigns/555`,
  id: "555",
  name: "C",
  status: "ENABLED",
  advertisingChannelType: "SEARCH",
  startDateTime: "2099-01-01 00:00:00",
  endDateTime: "2099-12-31 23:59:59",
  containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
  campaignBudget: `customers/${CID}/campaignBudgets/444`,
  primaryStatus: "LIMITED",
  primaryStatusReasons: ["BUDGET_CONSTRAINED"],
  biddingStrategyType: "MANUAL_CPC",
  manualCpc: {},
};
const budget = {
  resourceName: `customers/${CID}/campaignBudgets/444`,
  id: "444",
  name: "Shared",
  amountMicros: "10000000",
  period: "DAILY",
  deliveryMethod: "STANDARD",
  type: "STANDARD",
  status: "ENABLED",
  explicitlyShared: true,
  referenceCount: "3",
};
const adGroup = {
  resourceName: `customers/${CID}/adGroups/666`,
  id: "666",
  name: "G",
  status: "ENABLED",
  type: "SEARCH_STANDARD",
  campaign: campaign.resourceName,
  cpcBidMicros: "1000000",
  primaryStatus: "NOT_ELIGIBLE",
  primaryStatusReasons: ["CAMPAIGN_PAUSED"],
};
const adGroupAd = {
  ad: { id: "777", name: "A", type: "RESPONSIVE_SEARCH_AD", finalUrls: ["https://example.com"] },
  status: "ENABLED",
  adGroup: adGroup.resourceName,
  primaryStatus: "NOT_ELIGIBLE",
  primaryStatusReasons: ["AD_GROUP_AD_DISAPPROVED"],
  policySummary: { approvalStatus: "DISAPPROVED", reviewStatus: "REVIEWED" },
};
const criterion = {
  criterionId: "888",
  keyword: { text: "shoes", matchType: "EXACT" },
  status: "ENABLED",
  adGroup: adGroup.resourceName,
  primaryStatus: "ELIGIBLE",
  negative: false,
  effectiveCpcBidMicros: "1000000",
};

const PLATFORM: Record<string, Row> = {
  campaign: { campaign, campaignBudget: budget },
  ad_group: { adGroup, campaign },
  ad_group_ad: { adGroupAd, adGroup, campaign },
  ad_group_criterion: { adGroupCriterion: criterion, adGroup, campaign },
  campaign_budget: { campaignBudget: budget },
};

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

function routePlatform(platform: Record<string, Row> = PLATFORM) {
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: SEARCH,
    response: (req: WireRequest) => {
      const { query } = req.body as { query: string };
      if (query === CURRENCY_QUERY) return { results: [{ customer: { currencyCode: "EUR" } }] };
      const row = platform[/ FROM (\w+)/.exec(query)![1]!];
      return { results: row ? [project(row, query)] : [] };
    },
  });
}

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession("gads-delivery-wire");
  sdk = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

const queries = () =>
  stub
    .to(GADS_HOST)
    .filter((r) => r.path === SEARCH)
    .map((r) => (r.body as { query: string }).query);

type EntityType = keyof typeof SELECT;
const ENTITY_TYPES = Object.keys(SELECT) as EntityType[];
const FROM: Record<EntityType, string> = {
  campaign: "campaign",
  adGroup: "ad_group",
  ad: "ad_group_ad",
  keyword: "ad_group_criterion",
  campaignBudget: "campaign_budget",
};

const get = async (entityType: EntityType) =>
  (await getEntityLogic(
    GetEntityInputSchema.parse({ entityType, customerId: CID, entityId: "555" }),
    ctx,
    sdk
  )) as any;

const list = (entityType: EntityType) =>
  listEntitiesLogic(ListEntitiesInputSchema.parse({ entityType, customerId: CID }), ctx, sdk);

describe("default reads carry delivery state", () => {
  it.each(ENTITY_TYPES)(
    "%s: get and list send the exact query and return the row",
    async (type) => {
      routePlatform();
      const got = await get(type);
      expect(queries()[0]).toBe(`${SELECT[type]} WHERE ${ID_FIELD[type]} = 555 LIMIT 1 ${END}`);

      const listed = await list(type);
      const listQuery = queries().at(-1)!;
      expect(listQuery).toBe(`${SELECT[type]} ${END}`);
      expect(listed.entities).toEqual([project(PLATFORM[FROM[type]]!, listQuery)]);
      expect(got.entity).toEqual(listed.entities[0]);
    }
  );

  it("shows why an ad does not serve and a budget's sharing", async () => {
    routePlatform();
    expect((await get("ad")).entity.adGroupAd).toMatchObject({
      status: "ENABLED",
      primaryStatus: "NOT_ELIGIBLE",
      policySummary: { approvalStatus: "DISAPPROVED", reviewStatus: "REVIEWED" },
    });
    expect((await get("campaign")).entity.campaignBudget).toMatchObject({
      explicitlyShared: true,
      referenceCount: "3",
    });
  });

  it("leaves fields the platform omits absent, never 0 or false", async () => {
    routePlatform({
      campaign: { campaign: { id: "555", status: "PAUSED" }, campaignBudget: { id: "444" } },
    });
    const { entity } = await get("campaign");
    expect(entity).toEqual({
      campaign: { id: "555", status: "PAUSED" },
      campaignBudget: { id: "444" },
    });
  });

  it("surfaces the platform's refusal of a query", async () => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: SEARCH,
      status: 400,
      response: {
        error: { code: 400, message: "Unrecognized field", status: "INVALID_ARGUMENT" },
      },
    });
    await expect(get("campaign")).rejects.toThrow(/Unrecognized field/);
    await expect(list("adGroup")).rejects.toThrow(/Unrecognized field/);
  });
});

describe("canonical snapshot is unchanged by the added fields", () => {
  const snapshotOf = (out: any) => {
    const { entity: _entity, timestamp: _timestamp, ...snapshot } = out;
    return snapshot;
  };
  const base = { schemaVersion: 1, platform: "google_ads", accountId: CID };
  const daily = { daily: { amountMinor: 1000, currency: "EUR" }, lifetime: null };

  it("campaign", async () => {
    routePlatform();
    expect(snapshotOf(await get("campaign"))).toEqual({
      ...base,
      entityKind: "campaign",
      platformEntityId: "555",
      displayName: "C",
      status: { canonical: "active", platformRaw: "ENABLED" },
      budget: daily,
      schedule: { startAt: campaign.startDateTime, endAt: campaign.endDateTime },
    });
  });

  it("ad group: status and parent come from the ad group, not the joined campaign", async () => {
    routePlatform({
      ad_group: { adGroup, campaign: { id: "555", name: "C", status: "PAUSED" } },
    });
    expect(snapshotOf(await get("adGroup"))).toEqual({
      ...base,
      entityKind: "ad_group",
      platformEntityId: "555",
      displayName: "G",
      status: { canonical: "active", platformRaw: "ENABLED" },
      budget: { daily: null, lifetime: null },
      schedule: { startAt: null, endAt: null },
      parents: [{ kind: "campaign", id: "555" }],
    });
  });

  it("campaign budget", async () => {
    routePlatform();
    expect(snapshotOf(await get("campaignBudget"))).toEqual({
      ...base,
      entityKind: "campaign_budget",
      platformEntityId: "555",
      displayName: "Shared",
      status: { canonical: "active", platformRaw: "ENABLED" },
      budget: daily,
      schedule: { startAt: null, endAt: null },
    });
  });
});

describe("gads_duplicate_entity is unaffected", () => {
  const DUPLICATE_READ = `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time, campaign.contains_eu_political_advertising, campaign.campaign_budget, campaign.resource_name, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, campaign.bidding_strategy_type, campaign.bidding_strategy, campaign.manual_cpc.enhanced_cpc_enabled, campaign.maximize_conversions.target_cpa_micros, campaign.maximize_conversion_value.target_roas, campaign.maximize_conversion_value.target_roas_tolerance_percent_millis, campaign.target_cpa.target_cpa_micros, campaign.target_cpa.cpc_bid_ceiling_micros, campaign.target_cpa.cpc_bid_floor_micros, campaign.target_roas.target_roas, campaign.target_roas.target_roas_tolerance_percent_millis, campaign.target_roas.cpc_bid_ceiling_micros, campaign.target_roas.cpc_bid_floor_micros, campaign.target_spend.target_spend_micros, campaign.target_spend.cpc_bid_ceiling_micros, campaign.target_impression_share.location, campaign.target_impression_share.location_fraction_micros, campaign.target_impression_share.cpc_bid_ceiling_micros, campaign.percent_cpc.cpc_bid_ceiling_micros, campaign.percent_cpc.enhanced_cpc_enabled, campaign.commission.commission_rate_micros, campaign.target_cpc.target_cpc_micros, campaign_budget.explicitly_shared, campaign_budget.delivery_method, campaign_budget.type FROM campaign WHERE campaign.id = 555 LIMIT 1 ${END}`;

  it("reads and creates exactly as before", async () => {
    routePlatform();
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/campaigns:mutate`,
      response: { results: [{ resourceName: `customers/${CID}/campaigns/556` }] },
    });

    await duplicateEntityLogic(
      DuplicateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        entityId: "555",
      }),
      ctx,
      sdk
    );

    expect(queries()[0]).toBe(DUPLICATE_READ);
    const mutate = stub.to(GADS_HOST).find((r) => r.path.endsWith("/campaigns:mutate"));
    expect(mutate?.body).toEqual({
      operations: [
        {
          create: {
            name: "C",
            status: "PAUSED",
            advertisingChannelType: "SEARCH",
            containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
            campaignBudget: campaign.campaignBudget,
            manualCpc: {},
            startDateTime: campaign.startDateTime,
            endDateTime: campaign.endDateTime,
          },
        },
      ],
    });
  });

  it("drops the output-only fields even from a row that carries them", () => {
    const { payload } = buildGAdsDuplicateCopy("campaign", {
      campaign: { ...campaign, servingStatus: "SERVING" },
    });
    for (const key of ["primaryStatus", "primaryStatusReasons", "servingStatus"]) {
      expect(payload).not.toHaveProperty(key);
    }
  });
});

// basis: a live default read on 2026-12-28, where campaign.serving_status was SERVING on paused and
// removed campaigns while primary_status was right for each.
describe("campaign.serving_status", () => {
  it("is not asked for by a default read or by the not-serving example", () => {
    expect(buildListQuery("campaign")).not.toContain("serving_status");
    expect(buildListQuery("campaign")).toContain("campaign.primary_status");
    const text = gaqlReferenceResource.getContent() as string;
    expect(text).not.toMatch(/SELECT[^`]*serving_status/);
    expect(text).toContain("Do not judge delivery by `campaign.serving_status`");
  });
});

describe("gaql-reference resource", () => {
  it("shows the shared-budget and not-serving queries", () => {
    const text = gaqlReferenceResource.getContent() as string;
    expect(text).toContain("WHERE campaign.campaign_budget = 'customers/");
    expect(text).toContain("campaign.primary_status, campaign.primary_status_reasons");
  });
});
