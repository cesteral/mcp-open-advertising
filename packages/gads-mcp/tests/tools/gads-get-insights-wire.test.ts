// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The requests `gads_get_insights` sends, and what it makes of the answer.
 * Nothing here ran against a real account.
 *
 * basis: Google Ads API v26.
 * https://developers.google.com/google-ads/api/docs/query/date-ranges — the
 * predefined date range literals (LAST_90_DAYS is not one of them), LAST_N_DAYS
 * excluding today, and dates evaluated in `customer.time_zone`.
 * https://developers.google.com/google-ads/api/fields/v26/campaign, /ad_group,
 * /ad_group_ad, /keyword_view — `customer` (and the parent `campaign` /
 * `ad_group`) under "Attributed resources", so their fields are selectable.
 * https://developers.google.com/google-ads/api/fields/v26/customer —
 * `currency_code`, `time_zone` and
 * `conversion_tracking_setting.conversion_tracking_status` are selectable.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JsonRpcErrorCode } from "@cesteral/shared";
import {
  getInsightsLogic,
  GetInsightsInputSchema,
} from "../../src/mcp-server/tools/definitions/get-insights.tool.js";
import {
  installFetchStub,
  createWireSession,
  GADS_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const CID = "1234567890";
const ctx = { requestId: "insights-wire" } as any;
const ZONE_QUERY = "SELECT customer.time_zone FROM customer";
const CUSTOMER_FIELDS =
  "customer.currency_code, customer.time_zone, customer.conversion_tracking_setting.conversion_tracking_status";
const DEFAULT_METRICS =
  "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.ctr, metrics.average_cpc";
const TAIL =
  "ORDER BY metrics.impressions DESC LIMIT 10 PARAMETERS omit_unselected_resource_names=true";
const CONVERSION_WARNING =
  "This account does not use conversion tracking, so 0 conversions (and any CPA or ROAS) is not a measured zero.";

/** Everything the stubbed account could answer; a query gets only what it selects. */
const ACCOUNT: Record<string, unknown> = {
  "customer.currency_code": "SEK",
  "customer.time_zone": "Europe/Stockholm",
  "customer.conversion_tracking_setting.conversion_tracking_status":
    "CONVERSION_TRACKING_MANAGED_BY_SELF",
  "campaign.id": "111",
  "campaign.name": "Campaign A",
  "ad_group.id": "222",
  "ad_group.name": "Ad group A",
  "ad_group_ad.ad.id": "333",
  "ad_group_ad.ad.name": "Ad A",
  "ad_group_criterion.criterion_id": "444",
  "ad_group_criterion.keyword.text": "shoes",
  "metrics.impressions": "1000",
  "metrics.clicks": "10",
  "metrics.cost_micros": "5000000",
  "metrics.conversions": 0,
  "metrics.conversions_value": 0,
  "metrics.ctr": 0.01,
  "metrics.average_cpc": 500000,
};

const camel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

/** Answer only the SELECTed fields, nested and camelCased as the REST API does. */
function answer(query: string, account: Record<string, unknown>): Record<string, unknown> {
  const select = /^SELECT (.+?) FROM /.exec(query)![1]!;
  const row: Record<string, any> = {};
  for (const field of select.split(",").map((f) => f.trim())) {
    if (account[field] === undefined) continue;
    const path = field.split(".").map(camel);
    let node = row;
    for (const part of path.slice(0, -1)) node = node[part] ??= {};
    node[path[path.length - 1]!] = account[field];
  }
  return row;
}

let stub: FetchStub;
let session: WireSession;

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession("gads-insights-wire");
});

afterEach(() => {
  vi.useRealTimers();
  session.dispose();
  stub.restore();
});

function route(overrides: Record<string, unknown> = {}, rows = 1) {
  const account = { ...ACCOUNT, ...overrides };
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: `/v26/customers/${CID}/googleAds:search`,
    response: (req: WireRequest) => {
      const query = (req.body as { query: string }).query;
      const count = query === ZONE_QUERY ? 1 : rows;
      return { results: Array.from({ length: count }, () => answer(query, account)) };
    },
  });
}

function queries(): string[] {
  return stub.to(GADS_HOST).map((r) => (r.body as { query: string }).query);
}

function run(input: Record<string, unknown>) {
  return getInsightsLogic(
    GetInsightsInputSchema.parse({ customerId: CID, entityType: "campaign", ...input }),
    ctx,
    { sessionId: session.sessionId } as any
  );
}

const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};

describe("queries", () => {
  it.each([
    ["campaign", "campaign.id, campaign.name", "campaign"],
    ["adGroup", "ad_group.id, ad_group.name, campaign.id, campaign.name", "ad_group"],
    [
      "ad",
      "ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group.id, ad_group.name, campaign.id, campaign.name",
      "ad_group_ad",
    ],
    [
      "keyword",
      "ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group.id, ad_group.name, campaign.id, campaign.name",
      "keyword_view",
    ],
  ])("%s: one request with parents and customer fields", async (entityType, ids, resource) => {
    route();
    await run({ entityType, dateRange: "LAST_30_DAYS" });
    expect(queries()).toEqual([
      `SELECT ${ids}, ${DEFAULT_METRICS}, ${CUSTOMER_FIELDS} FROM ${resource} WHERE segments.date DURING LAST_30_DAYS ${TAIL}`,
    ]);
  });
});

describe("LAST_90_DAYS", () => {
  it("sends the 90 days before today in the account's time zone as BETWEEN", async () => {
    at("2026-03-31T23:30:00Z"); // already 1 April in Stockholm
    route();
    const out = await run({ dateRange: "LAST_90_DAYS" });
    expect(queries()).toEqual([
      ZONE_QUERY,
      `SELECT campaign.id, campaign.name, ${DEFAULT_METRICS}, ${CUSTOMER_FIELDS} FROM campaign WHERE segments.date BETWEEN '2026-01-01' AND '2026-03-31' ${TAIL}`,
    ]);
    expect(out.dateRange).toBe("LAST_90_DAYS");
    expect(out.startDate).toBeUndefined();
    expect(out.metricContext?.dateRange).toEqual({ start: "2026-01-01", end: "2026-03-31" });
  });

  it("uses the earlier day west of UTC", async () => {
    at("2026-04-01T03:00:00Z"); // still 31 March in Los Angeles
    route({ "customer.time_zone": "America/Los_Angeles" });
    await run({ dateRange: "LAST_90_DAYS" });
    expect(queries()[1]).toContain("BETWEEN '2025-12-31' AND '2026-03-30'");
  });

  it("reads the time zone once per session", async () => {
    route();
    await run({ dateRange: "LAST_90_DAYS" });
    await run({ dateRange: "LAST_90_DAYS" });
    expect(queries().filter((q) => q === ZONE_QUERY)).toHaveLength(1);
  });

  it("keeps the time zone and window when there are no rows", async () => {
    at("2026-06-15T12:00:00Z");
    route({}, 0);
    const out = await run({ dateRange: "LAST_90_DAYS" });
    expect(out.metricContext).toEqual({
      source: "google_ads",
      timezone: "Europe/Stockholm",
      dateRange: { start: "2026-03-17", end: "2026-06-14" },
      conversionEvent: expect.stringContaining("Conversions column"),
      maturity: {
        state: "provisional",
        finalAfter: "2026-09-12",
        note: expect.stringContaining("up to 90 days after the click"),
      },
    });
  });

  it.each([
    ["is absent", undefined],
    ["is not a time zone", "Not/AZone"],
  ])("refuses, without querying insights, when the zone %s", async (_label, zone) => {
    route({ "customer.time_zone": zone });
    await expect(run({ dateRange: "LAST_90_DAYS" })).rejects.toThrow(/startDate and endDate/);
    expect(queries()).toEqual([ZONE_QUERY]);
  });

  it("keeps the platform error's code and retries the read on the next call", async () => {
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/googleAds:search`,
      status: 403,
      response: { error: { code: 403, message: "denied", status: "PERMISSION_DENIED" } },
    });
    const failure = await run({ dateRange: "LAST_90_DAYS" }).catch((e) => e);
    expect(failure.message).toMatch(/startDate and endDate/);
    expect(failure.message).toContain("denied");
    expect(failure.code).toBe(JsonRpcErrorCode.Forbidden);
    route();
    await expect(run({ dateRange: "LAST_90_DAYS" })).resolves.toBeDefined();
  });
});

describe("metricContext", () => {
  it("takes currency and zone from the rows and keeps the customer out of them", async () => {
    at("2026-03-10T12:00:00Z");
    route();
    const out = await run({ dateRange: "LAST_7_DAYS", mode: "rows" });
    expect(out.metricContext).toEqual({
      source: "google_ads",
      currency: "SEK",
      timezone: "Europe/Stockholm",
      dateRange: { start: "2026-03-03", end: "2026-03-09" },
      conversionEvent: expect.stringContaining("Conversions column"),
      maturity: { state: "provisional", finalAfter: "2026-06-07", note: expect.any(String) },
    });
    expect(out.headers).toEqual(["campaign", "metrics"]);
    expect(out.rows![0]).not.toHaveProperty("customer");
  });

  it.each([
    ["TODAY", "2026-03-10", "2026-03-10"],
    ["YESTERDAY", "2026-03-09", "2026-03-09"],
    ["LAST_30_DAYS", "2026-02-08", "2026-03-09"],
    ["THIS_MONTH", "2026-03-01", "2026-03-10"],
    ["LAST_MONTH", "2026-02-01", "2026-02-28"],
  ])("resolves %s", async (dateRange, start, end) => {
    at("2026-03-10T12:00:00Z");
    route();
    const out = await run({ dateRange });
    expect(out.metricContext?.dateRange).toEqual({ start, end });
    expect(queries()[0]).toContain(`segments.date DURING ${dateRange} `);
  });

  it("leaves unknown fields absent when there are no rows", async () => {
    route({}, 0);
    const out = await run({ dateRange: "LAST_30_DAYS" });
    expect(out.metricContext).toEqual({
      source: "google_ads",
      conversionEvent: expect.any(String),
    });
    expect(out.warnings).toEqual([]);
  });

  it("leaves what the account did not answer absent", async () => {
    at("2026-03-10T12:00:00Z");
    route({ "customer.time_zone": undefined, "customer.currency_code": undefined });
    const out = await run({ dateRange: "TODAY" });
    expect(out.metricContext).toEqual({
      source: "google_ads",
      conversionEvent: expect.any(String),
    });
  });

  it("keeps caller dates", async () => {
    route();
    const out = await run({ startDate: "2026-01-01", endDate: "2026-01-31" });
    expect(out.metricContext?.dateRange).toEqual({ start: "2026-01-01", end: "2026-01-31" });
    expect(out.metricContext?.currency).toBe("SEK");
  });
});

describe("conversion tracking", () => {
  const STATUS = "customer.conversion_tracking_setting.conversion_tracking_status";

  it.each([
    ["default metrics", {}],
    ["a named conversion metric", { metrics: ["all_conversions"] }],
  ])("warns for an untracked account with %s", async (_label, input) => {
    route({ [STATUS]: "NOT_CONVERSION_TRACKED" });
    const out = await run({ dateRange: "LAST_30_DAYS", ...input });
    expect(out.warnings).toEqual([CONVERSION_WARNING]);
    expect(out.metricContext).not.toHaveProperty("conversionEvent");
  });

  it("gives no CPA or ROAS, rather than one from an unmeasured 0, for an untracked account", async () => {
    const figures = { "metrics.conversions": 2, "metrics.conversions_value": 50 };
    const input = {
      dateRange: "LAST_30_DAYS",
      metrics: ["cost_micros", "impressions", "conversions", "conversions_value"],
      includeComputedMetrics: true,
    };
    route(figures);
    expect((await run(input)).previewRows![0]!.computedMetrics).toEqual({
      cpa: 2.5,
      roas: 10,
      cpm: 5,
    });
    route({ ...figures, [STATUS]: "NOT_CONVERSION_TRACKED" });
    expect((await run(input)).previewRows![0]!.computedMetrics).toEqual({
      cpa: null,
      roas: null,
      cpm: 5,
    });
  });

  it("does not call all_conversions the Conversions column", async () => {
    at("2026-03-10T12:00:00Z");
    route();
    const out = await run({ dateRange: "LAST_7_DAYS", metrics: ["all_conversions"] });
    expect(out.metricContext).not.toHaveProperty("conversionEvent");
    expect(out.metricContext?.maturity?.state).toBe("provisional");
  });

  it("marks a window that holds today as incomplete", async () => {
    at("2026-03-10T12:00:00Z");
    route();
    const out = await run({ dateRange: "THIS_MONTH" });
    expect(out.metricContext?.maturity).toMatchObject({
      state: "incomplete",
      finalAfter: "2026-06-08",
    });
  });

  it("says nothing when no conversion metric was asked for", async () => {
    route({ [STATUS]: "NOT_CONVERSION_TRACKED" });
    const out = await run({ dateRange: "LAST_30_DAYS", metrics: ["clicks"] });
    expect(out.warnings).toEqual([]);
  });

  it.each([
    "UNKNOWN",
    "UNSPECIFIED",
    undefined,
    "CONVERSION_TRACKING_MANAGED_BY_SELF",
    "CONVERSION_TRACKING_MANAGED_BY_THIS_MANAGER",
    "CONVERSION_TRACKING_MANAGED_BY_ANOTHER_MANAGER",
  ])("says nothing for status %s", async (status) => {
    route({ [STATUS]: status });
    const out = await run({ dateRange: "LAST_30_DAYS" });
    expect(out.warnings).toEqual([]);
  });
});

describe("report view", () => {
  it("aggregates ad group rows by their parent campaign", async () => {
    route({}, 2);
    const out = await run({
      entityType: "adGroup",
      dateRange: "LAST_30_DAYS",
      aggregateBy: ["campaign"],
    });
    expect(out.totalRows).toBe(1);
    expect(out.headers).toContain("adGroup");
    expect(out.headers).toContain("campaign");
    expect(out.previewRows![0]!.campaign).toEqual({ id: "111", name: "Campaign A" });
  });

  it.each([
    ["adGroup", ["adGroup"], ["adGroup", "metrics"]],
    ["keyword", ["adGroupCriterion"], ["adGroupCriterion", "metrics"]],
    ["keyword", ["campaign"], ["campaign", "adGroupCriterion", "metrics"]],
  ])("%s grouped by %s leaves other parents out", async (entityType, aggregateBy, headers) => {
    route({}, 2);
    const out = await run({ entityType, dateRange: "LAST_30_DAYS", aggregateBy });
    expect([...out.headers].sort()).toEqual([...headers].sort());
    expect(out.warnings.join(" ")).not.toMatch(/"(campaign|adGroup)"/);
  });

  it("returns parent ids beside the entity", async () => {
    route();
    const out = await run({ entityType: "keyword", dateRange: "LAST_30_DAYS" });
    expect(out.previewRows![0]).toMatchObject({
      adGroupCriterion: { criterionId: "444", keyword: { text: "shoes" } },
      adGroup: { id: "222", name: "Ad group A" },
      campaign: { id: "111", name: "Campaign A" },
    });
  });
});
