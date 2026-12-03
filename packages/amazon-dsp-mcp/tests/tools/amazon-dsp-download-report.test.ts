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
    reportCsvStore: new ReportCsvStore({ namespace: "amazon_dsp" }),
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
    amazonDspReportingService: {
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

  // Fleet review amazon-dsp #7: a public non-S3 host passed the generic
  // checks, so the server would fetch any caller-chosen URL. Report locations
  // are presigned S3 (amzn/ads-advanced-tools-docs Postman: every example
  // `location` is *.s3.amazonaws.com).
  it.each([
    "https://example.com/report.csv",
    "https://attacker.example/amazonaws.com/report.csv",
    "https://amazonaws.com.attacker.example/report.csv",
  ])("refuses non-S3 host %s before fetching", async (downloadUrl) => {
    await expect(
      downloadReportLogic({ downloadUrl, mode: "rows" } as any, baseContext, baseSdkContext)
    ).rejects.toThrow("not an allowed report host");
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
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv", mode: "rows" },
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
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv", maxRows: 1 },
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
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://corvo-reports.s3.amazonaws.com/report.csv",
      10,
      undefined,
      { includeRawCsv: false }
    );
  });

  it("persists rawCsv and returns a report-csv://amazon_dsp/ URI when storeRawCsv is true", async () => {
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["advertiser"],
      rows: [["adv-1"]],
      totalRows: 1,
      rawCsv: '[{"advertiser":"adv-1"}]',
      rawMimeType: "application/json",
    });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.json",
        storeRawCsv: true,
      },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://corvo-reports.s3.amazonaws.com/report.json",
      10,
      undefined,
      { includeRawCsv: true }
    );
    expect(result.rawCsvResourceUri).toMatch(/^report-csv:\/\//);
    expect(result.rawCsvByteLength).toBe(Buffer.byteLength('[{"advertiser":"adv-1"}]', "utf8"));

    const { reportCsvStore } = await import("../../src/services/session-services.js");
    const entry = reportCsvStore.getByUri(result.rawCsvResourceUri!);
    expect(entry).toBeDefined();
    expect(entry!.csv).toBe('[{"advertiser":"adv-1"}]');
    expect(entry!.mimeType).toBe("application/json");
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
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://corvo-reports.s3.amazonaws.com/report.csv",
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
      rawMimeType: "text/csv",
    });

    await downloadReportLogic(
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockDownloadReport).toHaveBeenCalledWith(
      "https://corvo-reports.s3.amazonaws.com/report.csv",
      10,
      undefined,
      { includeRawCsv: true }
    );
  });

  it("returns spill metadata when the helper reports success (CSV)", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [["2026-03-01"]],
      totalRows: 1,
      rawCsv: "date\n2026-03-01\n",
      rawMimeType: "text/csv",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({
      spilled: true,
      bucket: "test-bucket",
      objectName: "amazonDsp/s-1/report-ts.csv",
      bytes: 128,
      rowCount: 1,
      signedUrl: "https://signed.example/report",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "text/csv",
    });

    const result = await downloadReportLogic(
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/reports/task-abc/report.csv" },
      baseContext,
      baseSdkContext
    );

    expect(mockSpillBodyToGcs).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "date\n2026-03-01\n",
        mimeType: "text/csv",
        sessionId: "test-session",
        server: "amazon_dsp",
        objectId: "report.csv",
        rowCount: 1,
      })
    );
    expect(result.spill).toEqual({
      bucket: "test-bucket",
      objectName: "amazonDsp/s-1/report-ts.csv",
      bytes: 128,
      rowCount: 1,
      signedUrl: "https://signed.example/report",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "text/csv",
    });
    expect(result.warnings).toEqual([]);
  });

  it("threads application/json mimeType through to the spill helper and metadata", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["advertiser"],
      rows: [["adv-1"]],
      totalRows: 1,
      rawCsv: '[{"advertiser":"adv-1"}]',
      rawMimeType: "application/json",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({
      spilled: true,
      bucket: "test-bucket",
      objectName: "amazonDsp/s-1/report-ts.json",
      bytes: 42,
      rowCount: 1,
      signedUrl: "https://signed.example/report.json",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "application/json",
    });

    const result = await downloadReportLogic(
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/reports/task-json/report.json" },
      baseContext,
      baseSdkContext
    );

    expect(mockSpillBodyToGcs).toHaveBeenCalledWith(
      expect.objectContaining({
        body: '[{"advertiser":"adv-1"}]',
        mimeType: "application/json",
        server: "amazon_dsp",
        objectId: "report.json",
      })
    );
    expect(result.spill).toEqual(
      expect.objectContaining({
        mimeType: "application/json",
        objectName: "amazonDsp/s-1/report-ts.json",
      })
    );
  });

  it("surfaces spill failures as a warning without breaking the response", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockDownloadReport.mockResolvedValueOnce({
      headers: ["date"],
      rows: [],
      totalRows: 0,
      rawCsv: "date\n",
      rawMimeType: "text/csv",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({ error: "gcs unreachable" });

    const result = await downloadReportLogic(
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv" },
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
      rawMimeType: "text/csv",
    });
    mockSpillBodyToGcs.mockResolvedValueOnce({ disabled: true, reason: "under-threshold" });

    const result = await downloadReportLogic(
      { downloadUrl: "https://corvo-reports.s3.amazonaws.com/report.csv" },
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
