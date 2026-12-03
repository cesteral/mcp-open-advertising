import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSpillBodyToGcs } = vi.hoisted(() => ({
  mockSpillBodyToGcs: vi.fn(),
}));

vi.mock("../../src/services/session-services.js", async () => {
  const { ReportCsvStore } = await import("@cesteral/shared");
  return {
    sessionServiceStore: {
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
      getAuthContext: vi.fn(),
    },
    reportCsvStore: new ReportCsvStore({ namespace: "snapchat" }),
  };
});

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    resolveSessionServicesFromStore: vi.fn(),
    spillBodyToGcs: mockSpillBodyToGcs,
  };
});

import { resolveSessionServicesFromStore } from "@cesteral/shared";
const mockResolveSession = vi.mocked(resolveSessionServicesFromStore);

import {
  downloadReportLogic,
  downloadReportResponseFormatter,
} from "../../src/mcp-server/tools/definitions/download-report.tool.js";

const mockDownloadReport = vi.fn();

beforeEach(() => {
  // Scrub the spill env so tests that don't opt into spill behavior stay
  // deterministic regardless of the developer's shell.
  delete process.env.REPORT_SPILL_BUCKET;
  mockDownloadReport.mockReset();
  mockSpillBodyToGcs.mockReset();
  mockSpillBodyToGcs.mockResolvedValue({ disabled: true, reason: "bucket-not-set" });
  mockResolveSession.mockReturnValue({
    snapchatReportingService: {
      downloadReport: mockDownloadReport,
    },
  } as any);
});

const baseContext = { requestId: "test-req" } as any;
const baseSdkContext = { sessionId: "test-session" } as any;

describe("downloadReportLogic", () => {
  // The URL comes from the MCP client and is fetched server-side.
  it.each([
    "https://169.254.169.254/computeMetadata/v1/",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://localhost/report.csv",
    "http://example.com/report.csv",
  ])("refuses %s before fetching", async (downloadUrl) => {
    await expect(
      downloadReportLogic({ downloadUrl, mode: "rows" } as any, baseContext, baseSdkContext)
    ).rejects.toThrow("download URL");
    expect(mockDownloadReport).not.toHaveBeenCalled();
  });

  it("returns parsed CSV data", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date", "impressions", "clicks"],
      rows: [
        ["2026-03-01", "1000", "50"],
        ["2026-03-02", "1200", "60"],
      ],
      totalRows: 2,
    });

    const result = await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv", mode: "rows" },
      baseContext,
      baseSdkContext
    );

    expect(result.headers).toEqual(["date", "impressions", "clicks"]);
    expect(result.rows).toHaveLength(2);
    expect(result.totalRows).toBe(2);
    expect(result.returnedRows).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.timestamp).toBeDefined();
  });

  it("indicates truncation when totalRows exceeds returned rows", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [["2026-03-01"]],
      totalRows: 5000,
    });

    const result = await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv", maxRows: 1 },
      baseContext,
      baseSdkContext
    );

    expect(result.truncated).toBe(true);
    expect(result.totalRows).toBe(5000);
  });

  it("uses summary fetch limit by default", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [],
      totalRows: 0,
    });

    await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://example.com/report.csv",
      10,
      undefined,
      { includeRawCsv: false }
    );
  });

  it("persists rawCsv and returns a report-csv://snapchat/ URI when storeRawCsv is true", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date", "spend"],
      rows: [["2026-03-01", "50"]],
      totalRows: 1,
      rawCsv: "date,spend\n2026-03-01,50\n",
    });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://example.com/report.csv",
        storeRawCsv: true,
      },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://example.com/report.csv",
      10,
      undefined,
      { includeRawCsv: true }
    );
    expect(result.rawCsvResourceUri).toMatch(/^report-csv:\/\//);
    expect(result.rawCsvByteLength).toBe(Buffer.byteLength("date,spend\n2026-03-01,50\n", "utf8"));

    const { reportCsvStore } = await import("../../src/services/session-services.js");
    const entry = reportCsvStore.getByUri(result.rawCsvResourceUri!);
    expect(entry).toBeDefined();
    expect(entry!.csv).toBe("date,spend\n2026-03-01,50\n");
  });
});

describe("GCS spill integration", () => {
  it("does not fetch rawCsv when neither storeRawCsv nor REPORT_SPILL_BUCKET is set", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [],
      totalRows: 0,
    });

    await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://example.com/report.csv",
      10,
      undefined,
      { includeRawCsv: false }
    );
  });

  it("forces includeRawCsv: true when REPORT_SPILL_BUCKET is set", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [["2026-03-01"]],
      totalRows: 1,
      rawCsv: "date\n2026-03-01\n",
    });

    await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://example.com/report.csv",
      10,
      undefined,
      { includeRawCsv: true }
    );
  });

  it("returns spill metadata when the helper reports success", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [["2026-03-01"]],
      totalRows: 1,
      rawCsv: "date\n2026-03-01\n",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({
      spilled: true,
      bucket: "test-bucket",
      objectName: "snapchat/s-1/report-ts.csv",
      bytes: 128,
      rowCount: 1,
      signedUrl: "https://signed.example/report",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "text/csv",
    });

    const result = await downloadReportLogic(
      { downloadUrl: "https://example.com/reports/tok-abc/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockSpillBodyToGcs).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "date\n2026-03-01\n",
        mimeType: "text/csv",
        sessionId: "test-session",
        server: "snapchat",
        objectId: "report.csv",
        rowCount: 1,
      })
    );
    expect(result.spill).toEqual({
      bucket: "test-bucket",
      objectName: "snapchat/s-1/report-ts.csv",
      bytes: 128,
      rowCount: 1,
      signedUrl: "https://signed.example/report",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "text/csv",
    });
    expect(result.warnings).toEqual([]);
  });

  it("surfaces spill failures as a warning without breaking the response", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [],
      totalRows: 0,
      rawCsv: "date\n",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({ error: "gcs unreachable" });

    const result = await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(result.spill).toEqual({ error: "gcs unreachable" });
    expect(result.warnings.some((w) => w.includes("gcs unreachable"))).toBe(true);
  });

  it("omits spill when the helper says disabled (bucket set but under threshold)", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [],
      totalRows: 0,
      rawCsv: "date\n",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({ disabled: true, reason: "under-threshold" });

    const result = await downloadReportLogic(
      { downloadUrl: "https://example.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(result.spill).toBeUndefined();
  });
});

describe("downloadReportResponseFormatter", () => {
  it("formats results with column info and sample rows", () => {
    const result = {
      totalRows: 2,
      returnedRows: 2,
      truncated: false,
      headers: ["date", "impressions"],
      selectedColumns: ["date", "impressions"],
      mode: "rows" as const,
      rows: [
        { date: "2026-03-01", impressions: "1000" },
        { date: "2026-03-02", impressions: "1200" },
      ],
      nextOffset: null,
      warnings: [],
      timestamp: "2026-03-04T00:00:00.000Z",
    };

    const content = downloadReportResponseFormatter(result);
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("Report data: 2 rows");
    expect(content[0].text).toContain("date, impressions");
  });

  it("shows truncation notice when truncated", () => {
    const result = {
      totalRows: 5000,
      returnedRows: 1000,
      truncated: true,
      headers: ["date"],
      selectedColumns: ["date"],
      mode: "rows" as const,
      rows: [{ date: "2026-03-01" }],
      nextOffset: 1000,
      warnings: [],
      timestamp: "2026-03-04T00:00:00.000Z",
    };

    const content = downloadReportResponseFormatter(result);
    expect(content[0].text).toContain("Showing 1000 of 5000 rows");
  });
});

// Fleet review 2026-09, snapchat #5: download_report computed CPA/CPM/CPC on
// raw micro-currency `spend`, while get_report / get_report_breakdowns convert
// the same async CSV to currency first.
describe("downloadReportLogic computed metrics (spend is micro-currency)", () => {
  it("converts spend and conversion value from micros before computing", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: [
        "spend",
        "impressions",
        "swipes",
        "conversion_purchases",
        "conversion_purchases_value",
      ],
      rows: [["25000000", "10000", "500", "5", "100000000"]],
      totalRows: 1,
    });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://analytics.snapchat.com/reports/t1/report.csv",
        mode: "rows",
        includeComputedMetrics: true,
      } as any,
      baseContext,
      baseSdkContext
    );

    const row = result.rows![0] as Record<string, string>;
    // 25.00 spend / 10,000 impressions → CPM 2.5; / 500 swipes → CPC 0.05;
    // / 5 purchases → CPA 5; 100.00 value / 25.00 spend → ROAS 4.
    expect(Number(row.cpm)).toBeCloseTo(2.5);
    expect(Number(row.cpc)).toBeCloseTo(0.05);
    expect(Number(row.cpa)).toBeCloseTo(5);
    expect(Number(row.roas)).toBeCloseTo(4);
    // The platform's own values are untouched.
    expect(row.spend).toBe("25000000");
  });
});
