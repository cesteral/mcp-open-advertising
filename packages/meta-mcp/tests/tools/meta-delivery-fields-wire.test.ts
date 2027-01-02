// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Delivery fields, money units, metric basis and the missing-actions warning on
 * the read tools, with only `fetch` stubbed. The stub answers ONLY the fields
 * the request named, as Graph does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEntityLogic } from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import { getInsightsLogic } from "../../src/mcp-server/tools/definitions/get-insights.tool.js";
import {
  getInsightsResponseFormatter,
  GetInsightsInputSchema,
} from "../../src/mcp-server/tools/definitions/get-insights.tool.js";
import { getInsightsBreakdownsLogic } from "../../src/mcp-server/tools/definitions/get-insights-breakdowns.tool.js";
import { listAdAccountsLogic } from "../../src/mcp-server/tools/definitions/list-ad-accounts.tool.js";
import {
  ListEntitiesOutputSchema,
  listEntitiesLogic,
  listEntitiesResponseFormatter,
} from "../../src/mcp-server/tools/definitions/list-entities.tool.js";
import {
  createWireSession,
  GRAPH_HOST,
  installFetchStub,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const context = { requestId: "r", timestamp: new Date().toISOString(), operation: "t" } as never;

let stub: FetchStub;
let session: WireSession;
let sdk: { sessionId: string };

beforeEach(async () => {
  stub = installFetchStub();
  session = await createWireSession();
  sdk = { sessionId: session.sessionId };
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

/** Graph answers the requested fields only (plus `id`). */
function only(req: WireRequest, node: Record<string, unknown>): Record<string, unknown> {
  const asked = new Set(["id", ...(req.query.fields ?? "").split(",")]);
  return Object.fromEntries(Object.entries(node).filter(([key]) => asked.has(key)));
}

function sent(path: RegExp | string): WireRequest[] {
  return stub
    .to(GRAPH_HOST)
    .filter((r) => (typeof path === "string" ? r.path.endsWith(path) : path.test(r.path)));
}

function routeNode(path: RegExp, node: Record<string, unknown>) {
  stub.route({ method: "GET", path, response: (req: WireRequest) => only(req, node) });
}

function routeList(path: RegExp, nodes: Record<string, unknown>[]) {
  stub.route({
    method: "GET",
    path,
    response: (req: WireRequest) => ({ data: nodes.map((node) => only(req, node)) }),
  });
}

// basis: Meta Marketing API reference, Ad Campaign / Ad Set / Ad / Ad Account
// (developers.facebook.com/docs/marketing-api/reference/ad-campaign, …/ad-account)
// and the v27.0 api_specs vendored in ../fixtures/graph-spec.json.
describe("default read fields", () => {
  const delivery: Record<string, string[]> = {
    campaign: ["effective_status", "issues_info", "spend_cap", "configured_status"],
    adSet: [
      "configured_status",
      "effective_status",
      "issues_info",
      "daily_spend_cap",
      "lifetime_spend_cap",
      "daily_min_spend_target",
      "lifetime_min_spend_target",
      "learning_stage_info",
    ],
    ad: ["configured_status", "effective_status", "issues_info"],
  };

  it.each(Object.entries(delivery))("%s reads name the delivery fields", async (type, fields) => {
    await getEntityLogic({ entityType: type, entityId: "123456789" }, context, sdk as never);
    const [request] = sent("/123456789");
    expect(request.method).toBe("GET");
    expect(request.query.fields.split(",")).toEqual(expect.arrayContaining(fields));
    expect(request.query.fields.split(",")).toEqual([...new Set(request.query.fields.split(","))]);
  });

  it("an ad set in a paused campaign shows effective_status, and the snapshot keeps status", async () => {
    routeNode(/\/123456789$/, {
      id: "123456789",
      status: "ACTIVE",
      effective_status: "CAMPAIGN_PAUSED",
      issues_info: [{ level: "CAMPAIGN", error_summary: "Campaign is paused" }],
    });
    const out = await getEntityLogic(
      { entityType: "adSet", entityId: "123456789" },
      context,
      sdk as never
    );
    expect(out.entity.effective_status).toBe("CAMPAIGN_PAUSED");
    expect(out.entity.issues_info).toHaveLength(1);
    expect(out.status).toEqual({ canonical: "active", platformRaw: "ACTIVE" });
  });

  it("lists ad accounts with the spend cap, disable reason and UTC offset", async () => {
    routeList(/\/me\/adaccounts$/, [
      { id: "act_123456789", spend_cap: "0", disable_reason: 0, timezone_offset_hours_utc: 1 },
    ]);
    const out = await listAdAccountsLogic({}, context, sdk as never);
    expect(sent("/me/adaccounts")[0].query.fields).toBe(
      "id,name,account_status,currency,timezone_name,amount_spent,balance,spend_cap,disable_reason,timezone_offset_hours_utc"
    );
    expect(out.accounts[0]).toMatchObject({ disable_reason: 0, timezone_offset_hours_utc: 1 });
  });

  it("keeps a caller's own fields", async () => {
    await listAdAccountsLogic({ fields: ["id"] }, context, sdk as never);
    expect(sent("/me/adaccounts")[0].query.fields).toBe("id");
  });
});

// basis: Meta Marketing API "Currencies"
// (developers.facebook.com/docs/marketing-api/currencies): offset 100 or 1.
describe("meta_list_entities money unit", () => {
  const list = () =>
    listEntitiesLogic(
      { entityType: "campaign", adAccountId: "act_123456789" },
      context,
      sdk as never
    );
  const accountReads = () => sent(/\/act_123456789$/);
  const text = (out: Awaited<ReturnType<typeof list>>) =>
    listEntitiesResponseFormatter(out)[0].text;

  it.each([
    ["SEK", 100],
    ["JPY", 1],
  ])("states %s amounts with %d units to one", async (currency, unitsPerMajor) => {
    routeList(/\/campaigns$/, [{ id: "1", daily_budget: "5000" }]);
    routeNode(/\/act_123456789$/, { currency });
    const out = await list();
    expect(out.moneyUnit).toEqual({ currency, unitsPerMajor });
    expect(ListEntitiesOutputSchema.parse(out).moneyUnit).toEqual(out.moneyUnit);
    expect(text(out)).toContain(
      `not ROAS values) are in ${currency}, ${unitsPerMajor} = 1 ${currency}.`
    );
    expect(accountReads()).toHaveLength(1);
    expect(accountReads()[0].query).toEqual({ fields: "currency" });

    await list();
    expect(accountReads()).toHaveLength(1);
  });

  it("omits the unit for a currency Meta's table does not list", async () => {
    routeList(/\/campaigns$/, [{ id: "1", spend_cap: "5000" }]);
    routeNode(/\/act_123456789$/, { currency: "KWD" });
    const out = await list();
    expect(out.moneyUnit).toEqual({ currency: "KWD" });
    expect(text(out)).toContain("are in KWD; how Meta counts them is not known.");
  });

  it("reads no currency when no row has an amount", async () => {
    routeList(/\/campaigns$/, [{ id: "1", name: "n" }]);
    const out = await list();
    expect("moneyUnit" in out).toBe(false);
    expect(accountReads()).toHaveLength(0);
    expect(text(out)).not.toContain("Amounts");
  });

  it.each([
    ["the account read fails", { status: 400, response: { error: { message: "no", code: 100 } } }],
    ["the account names no currency", { response: {} }],
  ])("still returns the list when %s", async (_name, answer) => {
    routeList(/\/campaigns$/, [{ id: "1", daily_budget: "5000" }]);
    stub.route({ method: "GET", path: /\/act_123456789$/, ...answer });
    const out = await list();
    expect(out.entities).toHaveLength(1);
    expect("moneyUnit" in out).toBe(false);
    expect(text(out)).toContain("The account's currency is not known");
    expect(text(out)).toContain("daily_budget, lifetime_budget, budget_remaining, bid_amount");

    const reads = accountReads().length;
    await list();
    expect(accountReads()).toHaveLength(reads);
    const later = Date.now() + 6 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    await list();
    clock.mockRestore();
    expect(accountReads().length).toBeGreaterThan(reads);
  });

  it("reports a platform error on the list itself", async () => {
    stub.route({
      method: "GET",
      path: /\/campaigns$/,
      status: 400,
      response: { error: { message: "bad", code: 100 } },
    });
    await expect(list()).rejects.toThrow();
  });
});

// basis: Meta Marketing API Ads Insights reference
// (developers.facebook.com/docs/marketing-api/reference/adgroup/insights):
// account_currency, date_start, date_stop, attribution_setting, actions.
describe("insights basis and warnings", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-10T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const row = {
    impressions: "100",
    account_currency: "SEK",
    date_start: "2026-08-01",
    date_stop: "2026-08-07",
    attribution_setting: "7d_click",
  };
  const fields = ["impressions", "actions", "account_currency", "attribution_setting"];

  /** date_start and date_stop come back whether or not they were named. */
  function routeInsights(rows: Record<string, unknown>[], next?: string) {
    routeNode(/\/act_\d+$/, { timezone_name: "Europe/Stockholm" });
    stub.route({
      method: "GET",
      path: /\/insights$/,
      response: (req: WireRequest) => ({
        data: rows.map((r) =>
          only(
            { ...req, query: { fields: `${req.query.fields},date_start,date_stop` } },
            r as Record<string, unknown>
          )
        ),
        ...(next ? { paging: { cursors: { after: next }, next: "https://example.com" } } : {}),
      }),
    });
  }
  const insights = (input: Record<string, unknown> = {}) =>
    getInsightsLogic(
      { entityId: "act_123456789", datePreset: "last_7d", fields, ...input } as never,
      context,
      sdk as never
    );
  const breakdowns = (input: Record<string, unknown> = {}) =>
    getInsightsBreakdownsLogic(
      {
        entityId: "act_123456789",
        breakdowns: ["country"],
        datePreset: "last_7d",
        fields,
        ...input,
      } as never,
      context,
      sdk as never
    );
  const MISSING = /Meta reported no actions for this selection/;

  it.each([
    ["meta_get_insights", insights],
    ["meta_get_insights_breakdowns", breakdowns],
  ])("%s fills the basis every row agrees on", async (_name, run) => {
    routeInsights([row, row]);
    const out = await run();
    expect(out.metricContext).toEqual({
      source: "meta_ads",
      currency: "SEK",
      dateRange: { start: "2026-08-01", end: "2026-08-07" },
      timezone: "Europe/Stockholm",
      maturity: { state: "provisional", finalAfter: "2026-09-04", note: expect.any(String) },
      conversionBasis: { attributionWindow: "7d_click", appliesTo: ["cpa", "roas"] },
    });
    const [request] = sent("/insights");
    expect(request.query.fields).toBe(fields.join(","));
    expect(request.query.date_preset).toBe("last_7d");
  });

  it.each([
    ["meta_get_insights", insights],
    ["meta_get_insights_breakdowns", breakdowns],
  ])("%s omits what rows disagree on or lack", async (_name, run) => {
    routeInsights([row, { impressions: "1", date_start: "2026-07-01", date_stop: "2026-08-07" }]);
    expect((await run()).metricContext).toEqual({
      source: "meta_ads",
      timezone: "Europe/Stockholm",
      maturity: expect.objectContaining({ state: "provisional" }),
    });
  });

  const DEFAULTS =
    "impressions,clicks,spend,cpc,cpm,ctr,reach,frequency,actions,action_values,conversions,cost_per_action_type";

  it.each([
    ["meta_get_insights", insights, DEFAULTS],
    [
      "meta_get_insights_breakdowns",
      breakdowns,
      "impressions,clicks,spend,cpc,cpm,ctr,reach,frequency,actions",
    ],
  ])("%s requests the basis fields with its defaults", async (_name, run, defaults) => {
    routeInsights([row]);
    const out = await run({ fields: undefined });
    expect(sent("/insights")[0].query.fields).toBe(
      `${defaults},account_currency,attribution_setting`
    );
    expect(out.metricContext?.currency).toBe("SEK");
    expect(out.headers).not.toContain("account_currency");
    expect(out.previewRows?.[0]).not.toHaveProperty("account_currency");
  });

  it.each([
    ["meta_get_insights", insights],
    ["meta_get_insights_breakdowns", breakdowns],
  ])("%s adds them to a caller's list and returns rows as asked", async (_name, run) => {
    routeInsights([
      { ...row, spend: "5" },
      { ...row, spend: "7" },
    ]);
    const out = await run({ fields: ["impressions", "spend"] });
    expect(sent("/insights")[0].query.fields).toBe(
      "impressions,spend,account_currency,attribution_setting"
    );
    expect(out.metricContext?.currency).toBe("SEK");
    expect([...out.headers].sort()).toEqual(["date_start", "date_stop", "impressions", "spend"]);
    expect(out.previewRows?.[0]).not.toHaveProperty("account_currency");
    expect(out.previewRows?.[0]).not.toHaveProperty("attribution_setting");

    const grouped = await run({ fields: ["impressions", "spend"], aggregateBy: ["date_start"] });
    expect(grouped.headers).not.toContain("account_currency");
    expect(grouped.previewRows?.[0]).toMatchObject({ impressions: 200, spend: 12 });
    expect(grouped.warnings.some((w) => w.includes("account_currency"))).toBe(false);
  });

  it("keeps account_currency in the rows, sent once, when the caller asked", async () => {
    routeInsights([row]);
    const out = await insights();
    expect(sent("/insights")[0].query.fields).toBe(fields.join(","));
    expect(out.previewRows?.[0]).toHaveProperty("account_currency", "SEK");
  });

  it("leaves currency absent when rows disagree", async () => {
    routeInsights([row, { ...row, account_currency: "EUR" }]);
    expect((await insights({ fields: ["impressions"] })).metricContext?.currency).toBeUndefined();
  });

  it("does not take a mixed attribution setting for a window", async () => {
    routeInsights([{ ...row, attribution_setting: "mixed" }]);
    const out = await insights();
    expect(out.metricContext?.conversionBasis).toBeUndefined();
    expect(out.warnings.some((w) => /different attribution settings/.test(w))).toBe(true);
  });

  it("warns when rows are attributed differently, and not when they agree", async () => {
    const mixed = /different attribution settings/;
    routeInsights([row, { ...row, attribution_setting: "1d_click" }]);
    expect((await insights()).warnings.some((w) => mixed.test(w))).toBe(true);
    routeInsights([row, row]);
    expect((await insights()).warnings.some((w) => mixed.test(w))).toBe(false);
  });

  it("marks a window that holds the account's today as incomplete", async () => {
    vi.setSystemTime(new Date("2026-08-06T22:30:00Z")); // already 7 August in Stockholm
    routeInsights([row]);
    expect((await insights()).metricContext?.maturity).toMatchObject({
      state: "incomplete",
      finalAfter: "2026-09-04",
    });
  });

  it("calls figures settled only after Meta's 28 days", async () => {
    vi.setSystemTime(new Date("2026-09-05T12:00:00Z"));
    routeInsights([row]);
    expect((await insights()).metricContext?.maturity?.state).toBe("settled");
  });

  it("reads the zone from the rows' account for a campaign, and keeps the account out", async () => {
    routeInsights([{ ...row, account_id: "123456789" }]);
    const out = await insights({ entityId: "456", fields: ["impressions"] });
    expect(sent("/insights")[0].query.fields).toBe(
      "impressions,account_currency,attribution_setting,account_id"
    );
    expect(sent(/\/act_123456789$/)).toHaveLength(1);
    expect(out.metricContext?.timezone).toBe("Europe/Stockholm");
    expect(out.previewRows?.[0]).not.toHaveProperty("account_id");
  });

  it("reads the zone once per session, and a report survives a failed read", async () => {
    routeInsights([row]);
    await insights();
    await insights();
    expect(sent(/\/act_123456789$/)).toHaveLength(1);

    stub.route({
      method: "GET",
      path: /\/act_987654321$/,
      status: 403,
      response: { error: { message: "no permission", code: 200 } },
    });
    const out = await insights({ entityId: "act_987654321" });
    expect(out.totalRows).toBe(1);
    expect(out.metricContext).not.toHaveProperty("timezone");
    await insights({ entityId: "act_987654321" });
    expect(sent(/\/act_987654321$/)).toHaveLength(1);
  });

  describe("conversions are of the one action type named", () => {
    const actions = [
      { action_type: "link_click", value: "25680" },
      { action_type: "landing_page_view", value: "19004" },
      { action_type: "purchase", value: "498" },
      // The same sales again, as Meta reports them.
      { action_type: "omni_purchase", value: "498" },
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "498" },
    ];
    const action_values = [
      { action_type: "omni_purchase", value: "244800" },
      { action_type: "purchase", value: "244800" },
    ];
    const delivered = { ...row, spend: "61200", impressions: "1200000", clicks: "26000" };
    const computed = async (data: Record<string, unknown>, conversionActionType?: string) => {
      routeInsights([data]);
      const out = await insights({
        fields: undefined,
        includeComputedMetrics: true,
        conversionActionType,
      });
      return { out, metrics: out.previewRows![0]!.computedMetrics as Record<string, unknown> };
    };

    it.each([
      ["as sent", actions],
      ["reversed", [...actions].reverse()],
    ])("counts 498 purchases, not 25,680 link clicks, with actions %s", async (_order, list) => {
      const { out, metrics } = await computed(
        { ...delivered, actions: list, action_values },
        "omni_purchase"
      );
      expect(metrics).toEqual({
        cpa: 122.89,
        roas: 4,
        cpm: 51,
        ctr: 2.1667,
        cpc: 2.35,
        conversionActionType: "omni_purchase",
        conversions: 498,
        conversionValue: 244800,
      });
      expect(out.metricContext?.conversionEvent).toBe("omni_purchase");
      const text = getInsightsResponseFormatter(out as never)[0] as { text: string };
      expect(text.text).toContain('"conversionEvent":"omni_purchase"');
      // The default figures stay in the rows, for the CPA to be checked against.
      expect(out.previewRows![0]).toMatchObject({ spend: "61200", actions: list });
    });

    it("gives no CPA or ROAS until a type is named, and lists the types", async () => {
      const { out, metrics } = await computed({ ...delivered, actions, action_values });
      expect(metrics).toMatchObject({ cpa: null, roas: null, conversions: null, cpm: 51 });
      const warning = out.warnings.find((w) => /no conversion was named/.test(w));
      expect(warning).toContain("omni_purchase");
      expect(out.metricContext).not.toHaveProperty("conversionEvent");
    });

    it("says when the named type is in no row", async () => {
      const clicksOnly = { ...delivered, actions: [actions[0]] };
      const { out, metrics } = await computed(clicksOnly, "omni_purchase");
      expect(metrics).toMatchObject({ conversions: 0, conversionValue: null, cpa: null });
      expect(out.warnings.some((w) => /No row reports the action type omni_purchase/.test(w))).toBe(
        true
      );
    });

    it.each([
      ["meta_get_insights", insights],
      ["meta_get_insights_breakdowns", breakdowns],
    ])("%s asks for the actions it needs, whatever fields were named", async (_name, run) => {
      routeInsights([{ ...delivered, actions, action_values }]);
      const out = await run({
        fields: ["spend", "impressions"],
        includeComputedMetrics: true,
        conversionActionType: "omni_purchase",
      });
      expect(sent("/insights")[0].query.fields).toContain(",actions,action_values");
      expect(out.previewRows![0]!.computedMetrics).toMatchObject({ cpa: 122.89, roas: 4 });
      expect(out.previewRows![0]).not.toHaveProperty("actions");
    });

    it("counts the one attribution window asked for, not Meta's default one", async () => {
      // basis: https://developers.facebook.com/docs/marketing-api/reference/ads-action-stats/
      const windowed = [{ action_type: "purchase", value: "10", "1d_click": "4" }];
      routeInsights([{ ...delivered, spend: "100", actions: windowed }]);
      const read = async (actionAttributionWindows: string[]) => {
        const out = await breakdowns({
          includeComputedMetrics: true,
          conversionActionType: "purchase",
          actionAttributionWindows,
        });
        const { cpa } = out.previewRows![0]!.computedMetrics as { cpa: number };
        return [cpa, out.metricContext?.conversionBasis?.attributionWindow];
      };
      expect(await read(["1d_click"])).toEqual([25, "1d_click"]);
      expect(await read(["1d_click", "7d_click"])).toEqual([10, "7d_click"]);
      expect(await read(["1d_click,7d_click"])).toEqual([10, "7d_click"]);
      expect(await read(["default"])).toEqual([10, "7d_click"]);
    });

    it("says why a window Meta gave no figure for has no CPA, and compares it like for like", async () => {
      const stat = { action_type: "purchase", value: "10" };
      routeInsights([
        { ...delivered, actions: [{ ...stat, "1d_click": "4" }] },
        { ...delivered, attribution_setting: "1d_view", actions: [stat] },
      ]);
      const out = await breakdowns({
        includeComputedMetrics: true,
        conversionActionType: "purchase",
        actionAttributionWindows: ["1d_click"],
      });
      expect(out.previewRows![1]!.computedMetrics).toMatchObject({ cpa: null, conversions: null });
      expect(out.warnings).toEqual([expect.stringContaining("no 1d_click figure for purchase")]);
    });

    it("refuses more than one type", () => {
      const parsed = GetInsightsInputSchema.safeParse({
        entityId: "act_123456789",
        conversionActionType: "purchase,omni_purchase",
      });
      expect(parsed.success).toBe(false);
    });
  });

  it("omits a preset's dateRange with a timeIncrement or further pages", async () => {
    routeInsights([row]);
    expect((await insights({ timeIncrement: "1" })).metricContext?.dateRange).toBeUndefined();
    routeInsights([row], "c1");
    expect((await insights({ maxRows: 1 })).metricContext?.dateRange).toBeUndefined();
  });

  it.each([
    ["meta_get_insights", insights],
    ["meta_get_insights_breakdowns", breakdowns],
  ])("%s warns once when no row carries actions", async (_name, run) => {
    routeInsights([row, row]);
    const out = await run();
    expect(out.warnings.filter((w) => MISSING.test(w))).toHaveLength(1);
  });

  it("warns for the default fields too", async () => {
    routeInsights([row]);
    const out = await insights({ fields: undefined });
    expect(sent("/insights")[0].query.fields.split(",")).toContain("actions");
    expect(out.warnings.some((w) => MISSING.test(w))).toBe(true);
  });

  it("warns for actions in a comma-joined field, not for conversions alone", async () => {
    routeInsights([row]);
    const joined = await insights({ fields: ["impressions, actions"] });
    expect(joined.warnings.some((w) => MISSING.test(w))).toBe(true);
    const conversions = await insights({ fields: ["impressions", "conversions"] });
    expect(conversions.warnings.some((w) => MISSING.test(w))).toBe(false);
  });

  it.each([
    ["columns", { columns: ["impressions", "account_currency"] }],
    ["aggregateBy", { aggregateBy: ["account_currency"] }],
  ])("counts account_currency in %s as asking for it", async (_name, view) => {
    routeInsights([row]);
    const out = await insights({ fields: ["impressions"], ...view });
    expect(sent("/insights")[0].query.fields).toBe(
      "impressions,account_currency,attribution_setting"
    );
    expect(out.previewRows?.[0]).toHaveProperty("account_currency", "SEK");
    expect(out.warnings.some((w) => /Unknown/.test(w))).toBe(false);
  });

  it("does not warn when a row has actions, none were asked, or nothing was shown", async () => {
    const actions = [{ action_type: "link_click", value: "1" }];
    routeInsights([row, { ...row, actions }]);
    expect((await insights()).warnings.some((w) => MISSING.test(w))).toBe(false);
    routeInsights([row]);
    expect((await insights({ fields: ["impressions"] })).warnings).toEqual([]);
    routeInsights([{ ...row, impressions: "0" }]);
    expect((await insights()).warnings).toEqual([]);
    routeInsights([]);
    expect((await insights()).warnings).toEqual([]);
  });

  it("does not speak for pages it has not read", async () => {
    routeInsights([row], "c1");
    const out = await insights({ maxRows: 1 });
    expect(out.warnings.some((w) => /lower bound/.test(w))).toBe(true);
    expect(out.warnings.some((w) => MISSING.test(w))).toBe(false);
    routeInsights([row]);
    expect((await insights({ after: "c1" })).warnings.some((w) => MISSING.test(w))).toBe(false);
  });

  it("warns alongside aggregation warnings", async () => {
    routeInsights([row, row]);
    const out = await insights({ aggregateBy: ["account_currency"] });
    expect(out.warnings.some((w) => MISSING.test(w))).toBe(true);
    expect(out.warnings.some((w) => /non-numeric/.test(w))).toBe(true);
    expect(out.metricContext?.currency).toBe("SEK");
  });

  it("reports a platform error", async () => {
    stub.route({
      method: "GET",
      path: /\/insights$/,
      status: 400,
      response: { error: { message: "bad", code: 100 } },
    });
    await expect(insights()).rejects.toThrow();
  });
});
