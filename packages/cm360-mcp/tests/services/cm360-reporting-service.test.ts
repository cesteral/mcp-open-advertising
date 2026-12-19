import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPlatformRateLimiter, type RateLimiter } from "@cesteral/shared";
import { CM360ReportingService } from "../../src/services/cm360/cm360-reporting-service.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

function createMockLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function createMockHttpClient() {
  return {
    fetch: vi.fn().mockResolvedValue({}),
    fetchRaw: vi.fn().mockResolvedValue({}),
  } as any;
}

// Real limiter (same factory the server uses), spied so call assertions keep
// working. Capacity is high so these tests exercise service logic; enforcement
// is covered in cm360-rate-limit.test.ts.
const limiters: RateLimiter[] = [];
function createMockRateLimiter() {
  const limiter = createPlatformRateLimiter("cm360", 1000);
  limiters.push(limiter);
  vi.spyOn(limiter, "consume");
  return limiter;
}

afterEach(() => {
  for (const l of limiters.splice(0)) l.destroy();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CM360ReportingService", () => {
  let service: CM360ReportingService;
  let logger: ReturnType<typeof createMockLogger>;
  let httpClient: ReturnType<typeof createMockHttpClient>;
  let rateLimiter: ReturnType<typeof createMockRateLimiter>;

  beforeEach(() => {
    logger = createMockLogger();
    httpClient = createMockHttpClient();
    rateLimiter = createMockRateLimiter();
    // Use short poll intervals and max 3 attempts for fast tests
    service = new CM360ReportingService(rateLimiter, httpClient, logger, "qu", 10, 3);
  });

  // ==========================================================================
  // createReport (non-blocking submit)
  // ==========================================================================

  describe("createReport", () => {
    it("creates report then runs it", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" }) // POST create
        .mockResolvedValueOnce({ id: "file-1" }); // POST run

      const result = await service.createReport("12345", {
        name: "Test Report",
        type: "STANDARD",
      });

      expect(result.reportId).toBe("report-1");
      expect(result.fileId).toBe("file-1");

      // Verify two calls: create + run
      expect(httpClient.fetch).toHaveBeenCalledTimes(2);

      const [createPath, , createOpts] = httpClient.fetch.mock.calls[0];
      expect(createPath).toBe("/userprofiles/12345/reports");
      expect(createOpts.method).toBe("POST");
      expect(JSON.parse(createOpts.body)).toEqual({
        name: "Test Report",
        type: "STANDARD",
      });

      const [runPath, , runOpts] = httpClient.fetch.mock.calls[1];
      expect(runPath).toBe("/userprofiles/12345/reports/report-1/run");
      expect(runOpts.method).toBe("POST");
    });

    it("consumes rate limiter twice (create + run)", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" });

      await service.createReport("12345", { name: "Test", type: "STANDARD" });

      expect(rateLimiter.consume).toHaveBeenCalledTimes(2);
      expect(rateLimiter.consume).toHaveBeenCalledWith("cm360:user:qu");
    });

    it("passes request context through", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" });

      const context = { requestId: "req-42" };
      await service.createReport("12345", { name: "Test", type: "STANDARD" }, context);

      const [, ctx1] = httpClient.fetch.mock.calls[0];
      const [, ctx2] = httpClient.fetch.mock.calls[1];
      expect(ctx1).toEqual(context);
      expect(ctx2).toEqual(context);
    });
  });

  // ==========================================================================
  // checkReportFile
  // ==========================================================================

  describe("checkReportFile", () => {
    it("fetches file status from correct path", async () => {
      httpClient.fetch.mockResolvedValueOnce({
        status: "PROCESSING",
      });

      const result = await service.checkReportFile("12345", "report-1", "file-1");

      const [path] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/userprofiles/12345/reports/report-1/files/file-1");
      expect(result.status).toBe("PROCESSING");
      expect(result.reportId).toBe("report-1");
      expect(result.fileId).toBe("file-1");
    });

    it("returns downloadUrl when report is available", async () => {
      httpClient.fetch.mockResolvedValueOnce({
        status: "REPORT_AVAILABLE",
        urls: { apiUrl: "https://example.com/download" },
      });

      const result = await service.checkReportFile("12345", "report-1", "file-1");

      expect(result.status).toBe("REPORT_AVAILABLE");
      expect(result.downloadUrl).toBe("https://example.com/download");
    });

    it("returns undefined downloadUrl when still processing", async () => {
      httpClient.fetch.mockResolvedValueOnce({
        status: "PROCESSING",
      });

      const result = await service.checkReportFile("12345", "report-1", "file-1");

      expect(result.downloadUrl).toBeUndefined();
    });

    it("defaults status to PROCESSING when missing", async () => {
      httpClient.fetch.mockResolvedValueOnce({});

      const result = await service.checkReportFile("12345", "report-1", "file-1");

      expect(result.status).toBe("PROCESSING");
    });

    it("consumes rate limiter", async () => {
      httpClient.fetch.mockResolvedValueOnce({ status: "PROCESSING" });

      await service.checkReportFile("12345", "report-1", "file-1");

      expect(rateLimiter.consume).toHaveBeenCalledWith("cm360:user:qu");
    });
  });

  // ==========================================================================
  // runReport (blocking with polling)
  // ==========================================================================

  describe("runReport", () => {
    const csvResponse = (body = "Report Fields\nimpressions\n10\n") =>
      ({ ok: true, status: 200, text: vi.fn().mockResolvedValue(body) }) as any;
    const available = {
      status: "REPORT_AVAILABLE",
      urls: { apiUrl: "https://example.com/download" },
    };
    const deleteCalls = () =>
      httpClient.fetch.mock.calls.filter(([, , opts]: any[]) => opts?.method === "DELETE");

    it("creates, runs, polls, downloads the file, then deletes the report it created", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" }) // create
        .mockResolvedValueOnce({ id: "file-1" }) // run
        .mockResolvedValueOnce({ status: "PROCESSING" }) // poll 1
        .mockResolvedValueOnce(available) // poll 2
        .mockResolvedValueOnce({}); // delete
      httpClient.fetchRaw.mockResolvedValueOnce(csvResponse());

      const result = await service.runReport("12345", { name: "Test", type: "STANDARD" });

      expect(result.reportId).toBe("report-1");
      expect(result.fileId).toBe("file-1");
      expect(result.csvText).toBe("Report Fields\nimpressions\n10\n");
      expect(result.cleanup).toEqual({ reportId: "report-1", deleted: true });
      expect(result).not.toHaveProperty("downloadUrl");
      expect(httpClient.fetch).toHaveBeenCalledTimes(5);
      // The download happens before the delete: the file belongs to the report.
      const order = [
        httpClient.fetchRaw.mock.invocationCallOrder[0],
        httpClient.fetch.mock.invocationCallOrder[4],
      ];
      expect(order[0]).toBeLessThan(order[1]!);
      const [path, , opts] = deleteCalls()[0]!;
      expect(path).toBe("/userprofiles/12345/reports/report-1");
      expect(opts.method).toBe("DELETE");
    });

    it("deletes the report it created when the report fails, and throws the report error", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce({ status: "FAILED" })
        .mockResolvedValueOnce({}); // delete

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        "CM360 report failed"
      );
      expect(deleteCalls()).toHaveLength(1);
      expect(deleteCalls()[0]![0]).toBe("/userprofiles/12345/reports/report-1");
    });

    it("deletes the report it created when the report is cancelled", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce({ status: "CANCELLED" })
        .mockResolvedValueOnce({}); // delete

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        "CM360 report cancelled"
      );
      expect(deleteCalls()).toHaveLength(1);
    });

    it("deletes the report it created when polling times out", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce({ status: "PROCESSING" })
        .mockResolvedValueOnce({ status: "PROCESSING" })
        .mockResolvedValueOnce({ status: "PROCESSING" })
        .mockResolvedValueOnce({}); // delete

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        /Report polling exceeded 3 attempts/
      );
      expect(deleteCalls()).toHaveLength(1);
    });

    it("deletes the report it created when the run request itself fails", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockRejectedValueOnce(new Error("run refused"))
        .mockResolvedValueOnce({}); // delete

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        "run refused"
      );
      expect(deleteCalls()).toHaveLength(1);
    });

    it("deletes the report it created when the download fails", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce(available)
        .mockResolvedValueOnce({}); // delete
      httpClient.fetchRaw.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        text: vi.fn().mockResolvedValue("backend error"),
      } as any);

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        /Failed to download report: 500/
      );
      expect(deleteCalls()).toHaveLength(1);
    });

    it("creates nothing to delete when the create request fails", async () => {
      httpClient.fetch.mockRejectedValueOnce(new Error("create refused"));

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        "create refused"
      );
      expect(deleteCalls()).toHaveLength(0);
    });

    it("never deletes a report it did not create", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce(available)
        .mockResolvedValueOnce({});
      httpClient.fetchRaw.mockResolvedValueOnce(csvResponse());

      await service.runReport("12345", { name: "Test", type: "STANDARD" });

      expect(deleteCalls().map(([path]: any[]) => path)).toEqual([
        "/userprofiles/12345/reports/report-1",
      ]);
    });

    it("returns a failed delete with the report, and still returns the data", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce(available)
        .mockRejectedValueOnce(new Error("403 Forbidden")); // delete
      httpClient.fetchRaw.mockResolvedValueOnce(csvResponse());

      const result = await service.runReport("12345", { name: "Test", type: "STANDARD" });

      expect(result.csvText).toContain("impressions");
      expect(result.cleanup).toEqual({
        reportId: "report-1",
        deleted: false,
        error: "403 Forbidden",
      });
      expect(logger.error).toHaveBeenCalled();
    });

    it("tells the caller a report was left behind when the run fails and the delete fails too", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce({ status: "FAILED" })
        .mockRejectedValueOnce(new Error("403 Forbidden")); // delete

      const error = await service
        .runReport("12345", { name: "Test", type: "STANDARD" })
        .catch((e: unknown) => e as any);

      expect(error.message).toContain("CM360 report failed");
      expect(error.message).toContain("report-1 could not be deleted");
      expect(error.data.cleanup).toEqual({
        reportId: "report-1",
        deleted: false,
        error: "403 Forbidden",
      });
    });

    it("refuses an available report that names no download URL, and deletes it", async () => {
      httpClient.fetch
        .mockResolvedValueOnce({ id: "report-1" })
        .mockResolvedValueOnce({ id: "file-1" })
        .mockResolvedValueOnce({ status: "REPORT_AVAILABLE" })
        .mockResolvedValueOnce({});

      await expect(service.runReport("12345", { name: "Test", type: "STANDARD" })).rejects.toThrow(
        /names no download URL/
      );
      expect(deleteCalls()).toHaveLength(1);
    });
  });

  // ==========================================================================
  // downloadReportFile
  // ==========================================================================

  describe("downloadReportFile", () => {
    it("delegates to httpClient.fetchRaw", async () => {
      const response = { ok: true, text: vi.fn().mockResolvedValue("csv data") } as any;
      httpClient.fetchRaw.mockResolvedValueOnce(response);

      const result = await service.downloadReportFile("https://example.com/download");

      expect(httpClient.fetchRaw).toHaveBeenCalledTimes(1);
      const [url, timeout, context, opts] = httpClient.fetchRaw.mock.calls[0];
      expect(url).toBe("https://example.com/download");
      expect(timeout).toBe(30_000);
      expect(opts.method).toBe("GET");
      expect(result).toBe(response);
    });

    it("uses custom timeout", async () => {
      httpClient.fetchRaw.mockResolvedValueOnce({ ok: true } as any);

      await service.downloadReportFile("https://example.com/download", 60_000);

      const [, timeout] = httpClient.fetchRaw.mock.calls[0];
      expect(timeout).toBe(60_000);
    });

    it("passes request context", async () => {
      httpClient.fetchRaw.mockResolvedValueOnce({ ok: true } as any);
      const context = { requestId: "req-99" };

      await service.downloadReportFile("https://example.com/download", 30_000, context);

      const [, , ctx] = httpClient.fetchRaw.mock.calls[0];
      expect(ctx).toEqual(context);
    });
  });
});
