// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolve } = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: resolve,
}));

import { getReportLogic } from "../../src/mcp-server/tools/definitions/get-report.tool.js";
import { getReportBreakdownsLogic } from "../../src/mcp-server/tools/definitions/get-report-breakdowns.tool.js";

const context = { requestId: "r" } as never;
const sdk = { sessionId: "s" } as never;

const HEADERS = [
  "campaignId",
  "totalCost",
  "impressions",
  "clickThroughs",
  "purchases14d",
  "sales14d",
];
const input = {
  accountId: "123456789",
  type: "campaign",
  dimensions: ["campaignId"],
  breakdowns: ["creativeId"],
  metrics: HEADERS.slice(1),
  timeUnit: "SUMMARY",
  startDate: "2026-09-01",
  endDate: "2026-09-07",
  mode: "rows",
  maxRows: 10,
  includeComputedMetrics: true,
};

function answer(rows: string[][]) {
  const report = vi.fn().mockResolvedValue({ headers: HEADERS, rows, totalRows: rows.length });
  resolve.mockReturnValue({
    amazonDspReportingService: { getReport: report, getReportBreakdowns: report },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-10T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ["get_report", getReportLogic],
  ["get_report_breakdowns", getReportBreakdownsLogic],
])("%s computed metrics", (_name, run) => {
  const call = async (rows: string[][]) => {
    answer(rows);
    return (await run({ ...input } as never, context, sdk)) as any;
  };

  it("computes from the report's own columns, and names the conversions counted", async () => {
    const out = await call([["1", "500", "100000", "1000", "50", "2000"]]);
    expect(out.rows[0]).toMatchObject({
      computed_cpa: "10",
      computed_roas: "4",
      computed_cpm: "5",
      computed_ctr: "1",
      computed_cpc: "0.5",
    });
    expect(out.metricContext).toEqual({
      source: "amazon_dsp",
      dateRange: { start: "2026-09-01", end: "2026-09-07" },
      conversionEvent: "CPA counts the report's purchases14d column; ROAS uses its sales14d column",
    });
  });

  it("leaves a figure the report does not give blank, not 0", async () => {
    const out = await call([["1", "500", "100000", "1000", "", ""]]);
    expect(out.rows[0]).toMatchObject({ computed_cpa: "", computed_roas: "", computed_cpm: "5" });
  });
});
