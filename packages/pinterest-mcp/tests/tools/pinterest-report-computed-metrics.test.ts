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
  "CAMPAIGN_ID",
  "SPEND_IN_MICRO_DOLLAR",
  "IMPRESSION_1",
  "CLICKTHROUGH_1",
  "TOTAL_CHECKOUT",
  "TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR",
];
const input = {
  adAccountId: "123456789",
  type: "CAMPAIGN",
  columns: HEADERS.slice(1),
  breakdowns: ["GENDER"],
  granularity: "TOTAL",
  startDate: "2026-09-01",
  endDate: "2026-09-07",
  mode: "rows",
  maxRows: 10,
  includeComputedMetrics: true,
};

function answer(rows: string[][]) {
  const report = vi.fn().mockResolvedValue({ headers: HEADERS, rows, totalRows: rows.length });
  resolve.mockReturnValue({
    pinterestReportingService: { getReport: report, getReportBreakdowns: report },
    boundAdAccountId: "123456789",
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
    const out = await call([["1", "500000000", "100000", "1000", "50", "2000000000"]]);
    expect(out.rows[0]).toMatchObject({
      computed_cpa: "10",
      computed_roas: "4",
      computed_cpm: "5",
      computed_ctr: "1",
      computed_cpc: "0.5",
    });
    expect(out.metricContext).toEqual({
      source: "pinterest",
      dateRange: { start: "2026-09-01", end: "2026-09-07" },
      conversionEvent:
        "CPA counts the report's TOTAL_CHECKOUT column; ROAS uses its TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR column",
    });
  });

  it("leaves a figure the report does not give blank, not 0", async () => {
    const out = await call([["1", "500000000", "100000", "1000", "", ""]]);
    expect(out.rows[0]).toMatchObject({ computed_cpa: "", computed_roas: "", computed_cpm: "5" });
  });
});
