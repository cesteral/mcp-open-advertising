// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ReportStatusSchema } from "@cesteral/shared";

const { mockResolveSessionServices, mockSpillBodyToGcs } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
  mockSpillBodyToGcs: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

// fetchWithTimeout lives in the shared package — mock it directly.
vi.mock("@cesteral/shared", async () => {
  const actual = await vi.importActual<typeof import("@cesteral/shared")>("@cesteral/shared");
  const fetchWithTimeout = vi.fn();
  return {
    ...actual,
    fetchWithTimeout,
    // Downloads go through the redirect-guarded fetch; route it to the same
    // mock with fetchWithTimeout's argument order so the assertions read alike.
    // The guard itself is exercised against a stubbed global fetch elsewhere.
    fetchGuardedDownload: (
      url: string,
      o: { timeoutMs: number; context?: unknown; init?: RequestInit }
    ) =>
      o.init === undefined
        ? fetchWithTimeout(url, o.timeoutMs, o.context)
        : fetchWithTimeout(url, o.timeoutMs, o.context, o.init),
    spillBodyToGcs: mockSpillBodyToGcs,
  };
});

import { checkReportStatusLogic } from "../../src/mcp-server/tools/definitions/check-report-status.tool.js";
import { downloadReportLogic } from "../../src/mcp-server/tools/definitions/download-report.tool.js";
import { fetchWithTimeout } from "@cesteral/shared";

function createMockContext() {
  return {
    requestId: "req-123",
    timestamp: new Date().toISOString(),
    operation: "test",
  } as any;
}

function createMockSdkContext(sessionId = "session-123") {
  return { sessionId } as any;
}

describe("ttd_check_report_status canonical shape", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveSessionServices.mockReturnValue({
      ttdReportingService: {
        checkReportExecution: vi.fn().mockResolvedValue({
          reportScheduleId: "sched-1",
          state: "Complete",
          execution: { ReportExecutionState: "Complete" },
          downloadUrl: "https://files.ttd.com/report.csv",
        }),
      },
    });
  });

  it("returns a ReportStatusSchema-conformant payload (Complete)", async () => {
    const result = await checkReportStatusLogic(
      { reportScheduleId: "sched-1" },
      createMockContext(),
      createMockSdkContext()
    );

    // The canonical subset must validate against ReportStatusSchema.
    const canonical = {
      state: result.state,
      ...(result.downloadUrl ? { downloadUrl: result.downloadUrl } : {}),
    };
    expect(() => ReportStatusSchema.parse(canonical)).not.toThrow();
    expect(result.state).toBe("complete");
  });

  it("maps TTD 'Pending' to canonical 'pending'", async () => {
    mockResolveSessionServices.mockReturnValue({
      ttdReportingService: {
        checkReportExecution: vi.fn().mockResolvedValue({
          reportScheduleId: "sched-2",
          state: "Pending",
          execution: {},
        }),
      },
    });

    const result = await checkReportStatusLogic(
      { reportScheduleId: "sched-2" },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.state).toBe("pending");
    expect(result.isComplete).toBe(false);
  });

  it("maps TTD 'Failed' to canonical 'failed'", async () => {
    mockResolveSessionServices.mockReturnValue({
      ttdReportingService: {
        checkReportExecution: vi.fn().mockResolvedValue({
          reportScheduleId: "sched-3",
          state: "Failed",
          execution: { ErrorMessage: "bad query" },
        }),
      },
    });

    const result = await checkReportStatusLogic(
      { reportScheduleId: "sched-3" },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.state).toBe("failed");
  });
});

describe("ttd_download_report computed metrics flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Scrub the spill env so tests that don't opt into spill behavior stay
    // deterministic regardless of the developer's shell.
    delete process.env.REPORT_SPILL_BUCKET;
    mockSpillBodyToGcs.mockReset();
    mockSpillBodyToGcs.mockResolvedValue({ disabled: true, reason: "bucket-not-set" });
    mockResolveSessionServices.mockReturnValue({
      authAdapter: {
        getAccessToken: vi.fn().mockResolvedValue("test-token"),
      },
    });
  });

  const CSV =
    "AdvertiserId,Impressions,Clicks,TotalCost,TotalConversions,TotalConversionsValue\n" +
    "adv-1,10000,200,100,4,400\n";

  function mockCsvResponse() {
    const bytes = new TextEncoder().encode(CSV);
    (fetchWithTimeout as any).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name === "content-type" ? "text/csv" : null) },
      arrayBuffer: async () => bytes.buffer.slice(0),
    });
  }

  it("does not emit computed-metric columns by default", async () => {
    mockCsvResponse();
    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/x/report.csv",
        mode: "rows",
        maxRows: 10,
        includeComputedMetrics: false,
      },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.headers).not.toContain("cpa");
    expect(result.headers).not.toContain("roas");
  });

  it("emits computed-metric columns when flag is true", async () => {
    mockCsvResponse();
    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/x/report.csv",
        mode: "rows",
        maxRows: 10,
        includeComputedMetrics: true,
      },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.headers).toEqual(expect.arrayContaining(["cpa", "roas", "cpm", "ctr", "cpc"]));
    const row = (result.rows ?? [])[0] ?? {};
    expect(row.cpa).toBe("25");
    expect(row.roas).toBe("4");
  });
});

describe("ttd_download_report storeRawCsv flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Scrub the spill env so tests that don't opt into spill behavior stay
    // deterministic regardless of the developer's shell.
    delete process.env.REPORT_SPILL_BUCKET;
    mockSpillBodyToGcs.mockReset();
    mockSpillBodyToGcs.mockResolvedValue({ disabled: true, reason: "bucket-not-set" });
    mockResolveSessionServices.mockReturnValue({
      authAdapter: {
        getAccessToken: vi.fn().mockResolvedValue("test-token"),
      },
    });
  });

  const CSV = "AdvertiserId,Impressions\nadv-1,10000\n";

  function mockCsvResponse() {
    const bytes = new TextEncoder().encode(CSV);
    (fetchWithTimeout as any).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name === "content-type" ? "text/csv" : null) },
      arrayBuffer: async () => bytes.buffer.slice(0),
    });
  }

  it("does not include rawCsvResourceUri by default", async () => {
    mockCsvResponse();
    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/x/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: false,
      },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.rawCsvResourceUri).toBeUndefined();
    expect(result.rawCsvByteLength).toBeUndefined();
  });

  it("returns a report-csv://ttd/ URI and byte length when storeRawCsv is true", async () => {
    mockCsvResponse();
    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/x/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: true,
      },
      createMockContext(),
      createMockSdkContext()
    );
    expect(result.rawCsvResourceUri).toMatch(/^report-csv:\/\//);
    expect(result.rawCsvByteLength).toBe(Buffer.byteLength(CSV, "utf8"));

    // The URI should resolve to the stored entry
    const { reportCsvStore } = await import("../../src/services/session-services.js");
    const entry = reportCsvStore.getByUri(result.rawCsvResourceUri!);
    expect(entry).toBeDefined();
    expect(entry!.csv).toBe(CSV);
  });
});

describe("GCS spill integration", () => {
  const CSV = "AdvertiserId,Impressions\nadv-1,10000\n";

  function mockCsvResponse() {
    const bytes = new TextEncoder().encode(CSV);
    (fetchWithTimeout as any).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name === "content-type" ? "text/csv" : null) },
      arrayBuffer: async () => bytes.buffer.slice(0),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.REPORT_SPILL_BUCKET;
    mockSpillBodyToGcs.mockReset();
    mockSpillBodyToGcs.mockResolvedValue({ disabled: true, reason: "bucket-not-set" });
    mockResolveSessionServices.mockReturnValue({
      authAdapter: {
        getAccessToken: vi.fn().mockResolvedValue("test-token"),
      },
    });
  });

  it("calls spillBodyToGcs with the TTD server slug and extracted report id", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockCsvResponse();

    await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/tok-abc/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: false,
      },
      createMockContext(),
      createMockSdkContext()
    );

    expect(mockSpillBodyToGcs).toHaveBeenCalledWith(
      expect.objectContaining({
        body: CSV,
        mimeType: "text/csv",
        sessionId: "session-123",
        server: "ttd",
        objectId: "report.csv",
        rowCount: 1,
      })
    );
  });

  it("returns spill metadata when the helper reports success", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockCsvResponse();
    mockSpillBodyToGcs.mockResolvedValueOnce({
      spilled: true,
      bucket: "test-bucket",
      objectName: "ttd/s-1/report-ts.csv",
      bytes: 128,
      rowCount: 1,
      signedUrl: "https://signed.example/report",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mimeType: "text/csv",
    });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/tok-abc/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: false,
      },
      createMockContext(),
      createMockSdkContext()
    );

    expect(result.spill).toEqual({
      bucket: "test-bucket",
      objectName: "ttd/s-1/report-ts.csv",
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
    mockCsvResponse();
    mockSpillBodyToGcs.mockResolvedValueOnce({ error: "gcs unreachable" });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/tok-abc/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: false,
      },
      createMockContext(),
      createMockSdkContext()
    );

    expect(result.spill).toEqual({ error: "gcs unreachable" });
    expect(result.warnings.some((w) => w.includes("gcs unreachable"))).toBe(true);
  });

  it("omits spill when the helper says disabled (bucket set but under threshold)", async () => {
    process.env.REPORT_SPILL_BUCKET = "test-bucket";
    mockCsvResponse();
    mockSpillBodyToGcs.mockResolvedValueOnce({ disabled: true, reason: "under-threshold" });

    const result = await downloadReportLogic(
      {
        downloadUrl: "https://reports.thetradedesk.com/results/tok-abc/report.csv",
        mode: "summary",
        includeComputedMetrics: false,
        storeRawCsv: false,
      },
      createMockContext(),
      createMockSdkContext()
    );

    expect(result.spill).toBeUndefined();
  });
});
