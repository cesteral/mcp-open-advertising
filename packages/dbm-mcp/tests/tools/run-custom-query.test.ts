import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  RunCustomQueryInputSchema,
  runCustomQueryLogic,
  type RunCustomQueryInput,
} from "../../src/mcp-server/tools/definitions/run-custom-query.tool.js";

function createMockContext() {
  return {
    requestId: "req-1",
    timestamp: new Date().toISOString(),
    operation: "test",
  } as any;
}

function makeStructuredRows(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => ({
    Date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    Impressions: 1000 + i,
    Clicks: 50 + i,
  }));
}

function createMockBidManagerService(rowCount: number) {
  return {
    executeCustomQuery: vi.fn().mockImplementation(async (req: any) => ({
      queryId: "q-1",
      reportId: "r-1",
      status: "DONE",
      rowCount,
      columns: ["Date", "Impressions", "Clicks"],
      data: makeStructuredRows(rowCount),
      __req: req,
    })),
  };
}

const baseInput: RunCustomQueryInput = {
  reportType: "STANDARD",
  groupBys: ["FILTER_DATE", "FILTER_LINE_ITEM"],
  metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
  dateRange: { preset: "LAST_7_DAYS" },
  strictValidation: false,
} as any;

describe("RunCustomQueryInputSchema", () => {
  it("accepts a preset date range", () => {
    const result = RunCustomQueryInputSchema.safeParse({
      reportType: "STANDARD",
      groupBys: ["FILTER_DATE"],
      metrics: ["METRIC_IMPRESSIONS"],
      dateRange: { preset: "LAST_7_DAYS" },
      strictValidation: false,
    });
    expect(result.success).toBe(true);
  });

  it("accepts an explicit date range", () => {
    const result = RunCustomQueryInputSchema.safeParse({
      reportType: "STANDARD",
      groupBys: ["FILTER_DATE"],
      metrics: ["METRIC_IMPRESSIONS"],
      dateRange: { startDate: "2026-01-01", endDate: "2026-01-31" },
      strictValidation: false,
    });
    expect(result.success).toBe(true);
  });

  it("rejects empty groupBys", () => {
    const result = RunCustomQueryInputSchema.safeParse({
      reportType: "STANDARD",
      groupBys: [],
      metrics: ["METRIC_IMPRESSIONS"],
      dateRange: { preset: "LAST_7_DAYS" },
      strictValidation: false,
    });
    expect(result.success).toBe(false);
  });

  it("accepts bounded view params", () => {
    const result = RunCustomQueryInputSchema.safeParse({
      reportType: "STANDARD",
      groupBys: ["FILTER_DATE"],
      metrics: ["METRIC_IMPRESSIONS"],
      dateRange: { preset: "LAST_7_DAYS" },
      strictValidation: false,
      mode: "rows",
      maxRows: 50,
      offset: 0,
      columns: ["Date", "Impressions"],
    });
    expect(result.success).toBe(true);
  });
});

describe("runCustomQueryLogic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a summary preview by default and forwards query params", async () => {
    const service = createMockBidManagerService(120);
    mockResolveSessionServices.mockReturnValue({ bidManagerService: service });

    const result = await runCustomQueryLogic(baseInput, createMockContext(), {
      sessionId: "s-1",
    } as any);

    expect(result.queryId).toBe("q-1");
    expect(result.reportId).toBe("r-1");
    expect(result.rowCount).toBe(120);
    expect(result.mode).toBe("summary");
    expect(result.previewRows).toHaveLength(10);
    expect(result.totalRows).toBe(120);
    expect(service.executeCustomQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        reportType: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_LINE_ITEM"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
        dateRange: { preset: "LAST_7_DAYS" },
      }),
      // No wall-time override: the synchronous tool is capped at reportSyncMaxWallTimeMs.
      { onCleanup: expect.any(Function) }
    );
  });

  it("returns up to 50 rows in rows mode by default", async () => {
    const service = createMockBidManagerService(120);
    mockResolveSessionServices.mockReturnValue({ bidManagerService: service });

    const result = await runCustomQueryLogic(
      { ...baseInput, mode: "rows" } as RunCustomQueryInput,
      createMockContext(),
      { sessionId: "s-1" } as any
    );

    expect(result.mode).toBe("rows");
    expect(result.rows).toHaveLength(50);
  });

  it("caps maxRows at 200 and warns when exceeded", async () => {
    const service = createMockBidManagerService(500);
    mockResolveSessionServices.mockReturnValue({ bidManagerService: service });

    const result = await runCustomQueryLogic(
      { ...baseInput, mode: "rows", maxRows: 1000 } as RunCustomQueryInput,
      createMockContext(),
      { sessionId: "s-1" } as any
    );

    expect(result.returnedRows).toBe(200);
    expect(result.warnings.some((w) => w.includes("200"))).toBe(true);
  });
});

describe("aggregateBy over dimension columns", () => {
  // Bid Manager writes groupBy columns first, then metrics (seen live).
  const columns = ["Date", "Line Item ID", "Impressions", "Clicks"];
  const data = [
    { Date: "2026/09/01", "Line Item ID": "111", Impressions: "100", Clicks: "1" },
    { Date: "2026/09/01", "Line Item ID": "222", Impressions: "200", Clicks: "2" },
    { Date: "2026/09/02", "Line Item ID": "111", Impressions: "300", Clicks: "3" },
  ];
  const input = (extra: Record<string, unknown>) =>
    RunCustomQueryInputSchema.parse({
      groupBys: ["FILTER_DATE", "FILTER_LINE_ITEM"],
      metrics: ["METRIC_IMPRESSIONS", "METRIC_CLICKS"],
      dateRange: { preset: "LAST_7_DAYS" },
      ...extra,
    });

  beforeEach(() => {
    mockResolveSessionServices.mockReturnValue({
      bidManagerService: {
        executeCustomQuery: vi.fn().mockResolvedValue({
          queryId: "q-1",
          reportId: "r-1",
          status: "DONE",
          rowCount: data.length,
          columns,
          data,
        }),
      },
    });
  });

  it("leaves a dimension column out instead of summing it, and says so", async () => {
    const result = await runCustomQueryLogic(input({ aggregateBy: ["Date"] }), createMockContext());

    expect(result.headers).toEqual(["Date", "Impressions", "Clicks"]);
    expect(result.previewRows).toEqual([
      { Date: "2026/09/01", Impressions: 300, Clicks: 3 },
      { Date: "2026/09/02", Impressions: 300, Clicks: 3 },
    ]);
    expect(result.warnings).toContain(
      "Dimension columns not in aggregateBy were left out of the aggregated rows: Line Item ID. " +
        "Add them to aggregateBy to group by them, or name them in aggregateMetrics (e.g. count) to aggregate them."
    );
  });

  it("aggregates a dimension column the caller names in aggregateMetrics", async () => {
    const result = await runCustomQueryLogic(
      input({ aggregateBy: ["Date"], aggregateMetrics: { "Line Item ID": "count" } }),
      createMockContext()
    );

    expect(result.previewRows?.[0]).toEqual({
      Date: "2026/09/01",
      "Line Item ID": 2,
      Impressions: 300,
      Clicks: 3,
    });
    expect(result.warnings.some((w) => w.startsWith("Dimension columns"))).toBe(false);
  });

  it("returns every column when not aggregating", async () => {
    const result = await runCustomQueryLogic(input({}), createMockContext());
    expect(result.headers).toEqual(columns);
  });

  it("keeps every column when aggregateBy names no report column (aggregation skipped)", async () => {
    const result = await runCustomQueryLogic(
      input({ aggregateBy: ["FILTER_DATE"] }),
      createMockContext()
    );

    expect(result.headers).toEqual(columns);
    expect(result.previewRows).toEqual(data);
    expect(result.warnings).toContain(
      "aggregateBy did not match any known columns; aggregation skipped."
    );
    expect(result.warnings.some((w) => w.startsWith("Dimension columns"))).toBe(false);
  });
});

describe("aggregateBy never sums cost across currencies", () => {
  const columns = [
    "Date",
    "Advertiser ID",
    "Advertiser Currency",
    "Impressions",
    "Total Media Cost (Advertiser Currency)",
  ];
  // Placeholder currencies: XTS is ISO 4217's testing code.
  const data = [
    {
      Date: "2026/09/01",
      "Advertiser ID": "111",
      "Advertiser Currency": "XTS",
      Impressions: "100",
      "Total Media Cost (Advertiser Currency)": "1.5",
    },
    {
      Date: "2026/09/01",
      "Advertiser ID": "222",
      "Advertiser Currency": "XXX",
      Impressions: "200",
      "Total Media Cost (Advertiser Currency)": "2",
    },
    {
      Date: "2026/09/01",
      "Advertiser ID": "333",
      "Advertiser Currency": "XTS",
      Impressions: "300",
      "Total Media Cost (Advertiser Currency)": "3",
    },
  ];

  beforeEach(() => {
    mockResolveSessionServices.mockReturnValue({
      bidManagerService: {
        executeCustomQuery: vi.fn().mockResolvedValue({
          queryId: "q-1",
          reportId: "r-1",
          status: "DONE",
          rowCount: data.length,
          columns,
          data,
        }),
      },
    });
  });

  it("adds the currency column to aggregateBy and says so", async () => {
    const result = await runCustomQueryLogic(
      RunCustomQueryInputSchema.parse({
        groupBys: ["FILTER_DATE", "FILTER_ADVERTISER", "FILTER_ADVERTISER_CURRENCY"],
        metrics: ["METRIC_IMPRESSIONS", "METRIC_TOTAL_MEDIA_COST_ADVERTISER"],
        dateRange: { preset: "LAST_7_DAYS" },
        aggregateBy: ["Date"],
      }),
      createMockContext()
    );

    expect(result.headers).toEqual([
      "Date",
      "Advertiser Currency",
      "Impressions",
      "Total Media Cost (Advertiser Currency)",
    ]);
    expect(result.previewRows).toEqual([
      {
        Date: "2026/09/01",
        "Advertiser Currency": "XTS",
        Impressions: 400,
        "Total Media Cost (Advertiser Currency)": 4.5,
      },
      {
        Date: "2026/09/01",
        "Advertiser Currency": "XXX",
        Impressions: 200,
        "Total Media Cost (Advertiser Currency)": 2,
      },
    ]);
    expect(result.warnings).toContain(
      "Added Advertiser Currency to aggregateBy: cost metrics are in that currency and are never summed across currencies."
    );
    expect(result.warnings).toContain(
      "Dimension columns not in aggregateBy were left out of the aggregated rows: Advertiser ID. " +
        "Add them to aggregateBy to group by them, or name them in aggregateMetrics (e.g. count) to aggregate them."
    );
  });
});
