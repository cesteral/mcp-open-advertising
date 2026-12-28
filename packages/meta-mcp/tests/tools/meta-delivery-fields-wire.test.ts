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
    expect((await run()).metricContext).toEqual({ source: "meta_ads" });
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
  ])("%s requests account_currency with its defaults", async (_name, run, defaults) => {
    routeInsights([row]);
    const out = await run({ fields: undefined });
    expect(sent("/insights")[0].query.fields).toBe(`${defaults},account_currency`);
    expect(out.metricContext?.currency).toBe("SEK");
    expect(out.headers).not.toContain("account_currency");
    expect(out.previewRows?.[0]).not.toHaveProperty("account_currency");
  });

  it.each([
    ["meta_get_insights", insights],
    ["meta_get_insights_breakdowns", breakdowns],
  ])("%s adds it to a caller's list and returns rows as asked", async (_name, run) => {
    routeInsights([
      { ...row, spend: "5" },
      { ...row, spend: "7" },
    ]);
    const out = await run({ fields: ["impressions", "spend"] });
    expect(sent("/insights")[0].query.fields).toBe("impressions,spend,account_currency");
    expect(out.metricContext?.currency).toBe("SEK");
    expect([...out.headers].sort()).toEqual(["date_start", "date_stop", "impressions", "spend"]);
    expect(out.previewRows?.[0]).not.toHaveProperty("account_currency");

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
    expect((await insights()).metricContext?.conversionBasis).toBeUndefined();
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
    expect(sent("/insights")[0].query.fields).toBe("impressions,account_currency");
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
