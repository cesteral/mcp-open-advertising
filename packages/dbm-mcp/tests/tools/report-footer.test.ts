// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Bid Manager's CSV totals row and metadata footer are not data, for every
 * tool that reads a report. Runs the real tool logic over real session
 * services with only the transport stubbed (see tests/helpers/wire.ts), so
 * the report goes through the same parser as in production.
 *
 * The fixtures reproduce the layout observed live (documented on
 * `parseBidManagerReport` in src/services/bid-manager/report-parser.ts) with
 * synthetic values: data rows, a totals row whose dimension columns are
 * empty, a blank line, then key/value metadata lines. Before the fix the
 * footer of a narrow report was read as rows (every column filled), and the
 * totals row was summed into the delivery tools' totals.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.hoisted(() => {
  process.env.REPORT_POLL_INITIAL_DELAY_MS = "1";
  process.env.REPORT_POLL_MAX_DELAY_MS = "1";
});

import {
  getCampaignDeliveryLogic,
  GetCampaignDeliveryInputSchema,
} from "../../src/mcp-server/tools/definitions/get-campaign-delivery.tool.js";
import {
  getHistoricalMetricsLogic,
  GetHistoricalMetricsInputSchema,
} from "../../src/mcp-server/tools/definitions/get-historical-metrics.tool.js";
import {
  getPacingStatusLogic,
  GetPacingStatusInputSchema,
} from "../../src/mcp-server/tools/definitions/get-pacing-status.tool.js";
import {
  runCustomQueryLogic,
  RunCustomQueryInputSchema,
} from "../../src/mcp-server/tools/definitions/run-custom-query.tool.js";
import {
  installWireStub,
  createWireSession,
  type WireStub,
  type WireSession,
} from "../helpers/wire.js";

const QUERY_ID = "1234567";
const REPORT_ID = "7654321";
const REPORT_URL = "https://storage.googleapis.com/dbm-reports/report-7654321.csv";
const ctx = { requestId: "footer-req" } as any;

/** The metadata footer, after the blank line that ends the data. */
function footer(groupBys: string[]): string[] {
  return [
    "Report Time:,2026/09/03 08:00 GMT",
    "Date Range:,2026/09/01 to 2026/09/02",
    ...groupBys.map((g) => `Group By:,${g}`),
    'MRC Accredited Metrics,"Clicks(Desktop Video, Desktop Display, Mobile Video)",Active View metrics are accredited only when Measurement Source = Measured',
    '"Reporting numbers from the previous month are finalized (for billing purposes) on the first of each month, unless communicated otherwise."',
    // A partner name that starts with a digit parses as a number, which is how
    // the footer once became a period in the historical series.
    "Filter by Partner ID:,1st Example Partner (123456789),2nd Partner (987654321),3rd Partner (111111111),4th Partner (222222222),5th Partner (333333333),6th Partner (444444444),7th Partner (555555555),8th Partner (666666666)",
    "",
  ];
}

/** Narrow report: the footer lines fill every one of its three columns. */
const NARROW_CSV = [
  "Date,Impressions,Clicks",
  "2026/09/01,1000,10",
  "2026/09/02,2000,20",
  ",3000,30",
  "",
  ...footer(["Date"]),
].join("\n");

/** The delivery tools' report (date, campaign, currency, five metrics). */
const DELIVERY_CSV = [
  "Date,Campaign ID,Advertiser Currency,Impressions,Clicks,Total Media Cost (Advertiser Currency),Total Conversions,Revenue (Advertiser Currency)",
  "2026/09/01,222,XTS,1000,10,5.500000,1,7.000000",
  "2026/09/02,222,XTS,2000,20,11.000000,2,14.000000",
  ",,,3000,30,16.500000,3,21.000000",
  "",
  ...footer(["Date", "Campaign ID", "Advertiser Currency"]),
].join("\n");

const EMPTY_CSV = [
  "Date,Impressions,Clicks",
  "",
  "No data returned by the reporting service.",
  ...footer(["Date"]),
].join("\n");

let stub: WireStub;
let session: WireSession;

function routeReport(csv: string) {
  stub.route({ method: "POST", path: "/v2/queries", response: { queryId: QUERY_ID } });
  stub.route({
    method: "POST",
    path: `/v2/queries/${QUERY_ID}:run`,
    response: { key: { queryId: QUERY_ID, reportId: REPORT_ID } },
  });
  stub.route({
    method: "GET",
    path: `/v2/queries/${QUERY_ID}/reports/${REPORT_ID}`,
    response: {
      key: { queryId: QUERY_ID, reportId: REPORT_ID },
      metadata: { status: { state: "DONE", format: "CSV" }, googleCloudStoragePath: REPORT_URL },
    },
  });
  stub.route({
    method: "GET",
    host: "storage.googleapis.com",
    path: "/dbm-reports/report-7654321.csv",
    rawBody: csv,
    contentType: "text/csv",
  });
  stub.route({ method: "DELETE", path: `/v2/queries/${QUERY_ID}`, response: {} });
}

beforeEach(() => {
  stub = installWireStub();
  session = createWireSession();
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

const sdk = () => ({ sessionId: session.sessionId }) as any;

describe("Bid Manager report footer is not data", () => {
  it("dbm_get_campaign_delivery totals count each data row once", async () => {
    routeReport(DELIVERY_CSV);
    const result = await getCampaignDeliveryLogic(
      GetCampaignDeliveryInputSchema.parse({
        advertiserId: "111",
        campaignId: "222",
        startDate: "2026-09-01",
        endDate: "2026-09-02",
      }),
      ctx,
      sdk()
    );
    expect(result.metrics).toMatchObject({
      impressions: 3000,
      clicks: 30,
      spend: 16.5,
      conversions: 3,
      revenue: 21,
    });
  });

  it("dbm_get_historical_metrics has no footer period", async () => {
    routeReport(DELIVERY_CSV);
    const result = await getHistoricalMetricsLogic(
      GetHistoricalMetricsInputSchema.parse({
        advertiserId: "111",
        campaignId: "222",
        startDate: "2026-09-01",
        endDate: "2026-09-02",
      }),
      ctx,
      sdk()
    );
    expect(result.timeSeries.map((p) => p.date)).toEqual(["2026-09-01", "2026-09-02"]);
    expect(result.summary.totalClicks).toBe(30);
  });

  it("dbm_get_pacing_status spend excludes the totals row", async () => {
    routeReport(DELIVERY_CSV);
    const result = await getPacingStatusLogic(
      GetPacingStatusInputSchema.parse({
        advertiserId: "111",
        campaignId: "222",
        budgetTotal: 100,
        flightStartDate: "2026-01-01",
        flightEndDate: "2026-01-31",
      }),
      ctx,
      sdk()
    );
    expect(result.budget.spent).toBe(16.5);
    // No currency given: unknown (ISO XXX), never a USD default.
    expect(result.budget.currency).toBe("XXX");
    expect(result.pacing.actualSpendPercent).toBe(16.5);
  });

  it("dbm_run_custom_query returns only the data rows of a narrow report", async () => {
    routeReport(NARROW_CSV);
    const result = await runCustomQueryLogic(
      RunCustomQueryInputSchema.parse({
        groupBys: ["FILTER_DATE"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
        dateRange: { preset: "LAST_7_DAYS" },
      }),
      ctx,
      sdk()
    );
    expect(result.rowCount).toBe(2);
    expect(result.totalRows).toBe(2);
    expect(result.headers).toEqual(["Date", "Impressions", "Clicks"]);
    expect(result.previewRows).toEqual([
      { Date: "2026/09/01", Impressions: "1000", Clicks: "10" },
      { Date: "2026/09/02", Impressions: "2000", Clicks: "20" },
    ]);
  });

  it("dbm_run_custom_query aggregateBy makes no group from the footer", async () => {
    routeReport(NARROW_CSV);
    const result = await runCustomQueryLogic(
      RunCustomQueryInputSchema.parse({
        groupBys: ["FILTER_DATE"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
        dateRange: { preset: "LAST_7_DAYS" },
        aggregateBy: ["Date"],
      }),
      ctx,
      sdk()
    );
    expect(result.totalRows).toBe(2);
    expect(result.previewRows?.map((r) => r.Date)).toEqual(["2026/09/01", "2026/09/02"]);
  });

  it("dbm_run_custom_query reads an empty report as no rows, keeping its columns", async () => {
    routeReport(EMPTY_CSV);
    const result = await runCustomQueryLogic(
      RunCustomQueryInputSchema.parse({
        groupBys: ["FILTER_DATE"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
        dateRange: { preset: "LAST_7_DAYS" },
      }),
      ctx,
      sdk()
    );
    expect(result.rowCount).toBe(0);
    expect(result.headers).toEqual(["Date", "Impressions", "Clicks"]);
    expect(result.previewRows).toEqual([]);
  });
});
