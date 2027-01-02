// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import {
  ComputedMetricsFlagSchema,
  appendComputedMetricColumns,
  appendComputedMetricsToRows,
  computeGoogleRowMetrics,
} from "../../src/utils/reporting/computed-metrics.js";

describe("ComputedMetricsFlagSchema", () => {
  it("defaults includeComputedMetrics to false", () => {
    const parsed = ComputedMetricsFlagSchema.parse({});
    expect(parsed.includeComputedMetrics).toBe(false);
  });

  it("accepts explicit true", () => {
    const parsed = ComputedMetricsFlagSchema.parse({ includeComputedMetrics: true });
    expect(parsed.includeComputedMetrics).toBe(true);
  });
});

describe("appendComputedMetricsToRows", () => {
  it("appends CPA/ROAS/CPM/CTR/CPC columns per row", () => {
    const rows = [
      {
        cost: "100",
        impressions: "10000",
        clicks: "200",
        conversions: "4",
        conversionValue: "400",
      },
    ];
    const out = appendComputedMetricsToRows(rows);
    expect(out[0]).toMatchObject({
      cpa: "25",
      roas: "4",
      cpm: "10",
      ctr: "2",
      cpc: "0.5",
    });
  });

  it("emits warning when required input missing", () => {
    const rows = [{ cost: "100", impressions: "1000" }];
    const out = appendComputedMetricsToRows(rows);
    expect(out[0]!.cpa).toBe("");
    expect(out[0]!._computedMetricsWarnings).toContain("missing:clicks");
  });

  it("is a no-op on empty input", () => {
    expect(appendComputedMetricsToRows([])).toEqual([]);
  });

  it("resolves column aliases", () => {
    const rows = [{ spend: "50", imps: "5000", clicks: "100", conversions: "2", revenue: "100" }];
    const out = appendComputedMetricsToRows(rows, {
      cost: ["spend"],
      impressions: ["imps"],
      conversionValue: ["revenue"],
    });
    expect(out[0]!._computedMetricsWarnings).toBeUndefined();
    expect(out[0]!.cpa).toBe("25");
  });
});

describe("appendComputedMetricsToRows moneyDivisor", () => {
  it("converts cost and conversion value before computing, leaving the row as sent", () => {
    const out = appendComputedMetricsToRows(
      [
        {
          cost: "25000000",
          impressions: "10000",
          clicks: "500",
          conversions: "5",
          conversionValue: "100000000",
        },
      ],
      {},
      { moneyDivisor: 1_000_000 }
    );
    expect(Number(out[0]!.cpm)).toBeCloseTo(2.5);
    expect(Number(out[0]!.cpc)).toBeCloseTo(0.05);
    expect(Number(out[0]!.cpa)).toBeCloseTo(5);
    expect(Number(out[0]!.roas)).toBeCloseTo(4);
    expect(out[0]!.cost).toBe("25000000");
  });
});

describe("missing is not zero", () => {
  const row = {
    cost: "100",
    impressions: "1000",
    clicks: "10",
    conversions: "0",
    conversionValue: "0",
  };

  it("gives a ROAS of 0 for a reported value of 0 and a blank for an unreported one", () => {
    const [zero, blank, text] = appendComputedMetricsToRows([
      row,
      { ...row, conversionValue: "" },
      { ...row, conversionValue: "--" },
    ]);
    expect(zero!.roas).toBe("0");
    expect(blank!.roas).toBe("");
    expect(text!.roas).toBe("");
    expect(zero!.cpa).toBe("");
  });

  it("finds columns whatever their case, with a divisor per column", () => {
    const out = appendComputedMetricColumns(
      ["SPEND_IN_MICRO_DOLLAR", "Revenue", "Impressions", "Clicks", "Conversions"],
      [["25000000", "100", "10000", "500", "5"]],
      {
        cost: [{ column: "spend_in_micro_dollar", divisor: 1_000_000 }],
        conversionValue: ["revenue"],
      }
    );
    expect(out.headers.slice(-5)).toEqual([
      "computed_cpa",
      "computed_roas",
      "computed_cpm",
      "computed_ctr",
      "computed_cpc",
    ]);
    expect(out.rows[0]!.slice(-5)).toEqual(["5", "4", "2.5", "5", "0.05"]);
  });
});

describe("computeGoogleRowMetrics", () => {
  const figures = { conversions: "10", impressions: "1000" };

  it.each([
    ["camelCase", { ...figures, costMicros: "5000000", conversionsValue: "100" }],
    ["snake_case", { ...figures, cost_micros: "5000000", conversions_value: "100" }],
  ])("reads the %s names", (_label, metrics) => {
    expect(computeGoogleRowMetrics(metrics)).toEqual({ cpa: 0.5, roas: 20, cpm: 5 });
  });

  it.each([
    ["a metric that was not selected", { costMicros: "5000000" }],
    [
      "nothing to divide by",
      { costMicros: "0", conversionsValue: "9", ...figures, impressions: 0, conversions: 0 },
    ],
  ])("is null for %s", (_label, metrics) => {
    expect(computeGoogleRowMetrics(metrics)).toEqual({ cpa: null, roas: null, cpm: null });
  });

  it("gives no conversion metric where conversions are not measured", () => {
    const metrics = { ...figures, costMicros: "5000000", conversionsValue: "100" };
    expect(computeGoogleRowMetrics(metrics, { conversionsMeasured: false })).toEqual({
      cpa: null,
      roas: null,
      cpm: 5,
    });
  });
});
