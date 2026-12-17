import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSpiedTtdRateLimiter } from "../helpers/spied-limiter.js";
import {
  TtdReportingService,
  type TtdReportConfig,
} from "../../src/services/ttd/ttd-reporting-service.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

function createMockLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
    level: "debug",
  } as any;
}

function createMockHttpClient() {
  return {
    fetch: vi.fn().mockResolvedValue({}),
    quotaClient: "test-client",
  } as any;
}

function createMockRateLimiter() {
  return createSpiedTtdRateLimiter();
}

/** Standard report config for tests. */
function sampleReportConfig(): TtdReportConfig {
  return {
    ReportScheduleName: "Test Report",
    ReportScheduleType: "Once",
    ReportDateRange: "Last7Days",
    ReportDimensions: ["AdvertiserId"],
    ReportMetrics: ["Impressions", "Clicks"],
    AdvertiserFilters: ["adv-1"],
  } as TtdReportConfig;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("TtdReportingService", () => {
  let service: TtdReportingService;
  let logger: ReturnType<typeof createMockLogger>;
  let httpClient: ReturnType<typeof createMockHttpClient>;
  let rateLimiter: ReturnType<typeof createMockRateLimiter>;

  beforeEach(() => {
    // The real limiter's cleanup interval must be a real timer: created under
    // fake timers, `runAllTimersAsync` would tick it forever.
    rateLimiter = createMockRateLimiter();
    vi.useFakeTimers({ shouldAdvanceTime: false });

    logger = createMockLogger();
    httpClient = createMockHttpClient();
    service = new TtdReportingService(rateLimiter, httpClient, logger);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ==========================================================================
  // runReport
  // ==========================================================================

  describe("runReport", () => {
    // Polling runs on /myreports/reportexecution/query/advertisers, which is
    // advertiser-scoped. A schedule created without AdvertiserFilters used to
    // be POSTed first and only then fail, orphaning it in the TTD account.
    it.each([
      ["missing", undefined],
      ["empty", []],
    ])(
      "refuses a config with %s AdvertiserFilters before creating any schedule",
      async (_label, filters) => {
        const config = { ...sampleReportConfig(), AdvertiserFilters: filters } as TtdReportConfig;

        await expect(service.runReport(config)).rejects.toThrow(/at least one advertiser/);
        expect(httpClient.fetch).not.toHaveBeenCalled();
      }
    );

    it("creates report schedule via POST to /myreports/reportschedule", async () => {
      const config = sampleReportConfig();

      // 1) Create schedule response
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      // 2) Poll response -- complete immediately
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Complete" }],
      });

      const resultPromise = service.runReport(config);
      await vi.runAllTimersAsync();
      await resultPromise;

      // First call is the schedule creation
      const [path, , options] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/myreports/reportschedule");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual(config);
    });

    it("polls for execution via POST to /myreports/reportexecution/query/reportschedule", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Complete" }],
      });

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      await resultPromise;

      // Second call is the poll
      const [path, , options] = httpClient.fetch.mock.calls[1];
      expect(path).toBe("/myreports/reportexecution/query/advertisers");
      expect(options.method).toBe("POST");
      const body = JSON.parse(options.body);
      expect(body.ReportScheduleIds).toHaveLength(1);
      expect(body.AdvertiserIds).toEqual(["adv-1"]);
      expect(body.PageSize).toBe(1);
    });

    it("deletes the one-shot schedule after a completed run, and a failed delete does not mask the result", async () => {
      const execution = { ReportExecutionState: "Complete" };
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValueOnce({ Result: [execution] });
      httpClient.fetch.mockRejectedValueOnce(new Error("delete refused"));

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(result).toEqual({ reportScheduleId: "sched-1", execution });
      const [path, , options] = httpClient.fetch.mock.calls[2];
      expect(path).toBe("/myreports/reportschedule/sched-1");
      expect(options.method).toBe("DELETE");
      expect(logger.warn).toHaveBeenCalled();
    });

    it("on a Failed run, deletes only the schedule it created and a failed delete keeps the original error", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-7" });
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Failed", ErrorMessage: "bad query" }],
      });
      httpClient.fetch.mockRejectedValueOnce(new Error("delete refused"));

      const errorPromise = service.runReport(sampleReportConfig()).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = await errorPromise;

      expect((error as Error).message).toContain("Report execution failed");
      const deletes = httpClient.fetch.mock.calls.filter(([, , o]) => o?.method === "DELETE");
      expect(deletes.map(([path]) => path)).toEqual(["/myreports/reportschedule/sched-7"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reportScheduleId: "sched-7" }),
        expect.stringContaining("left in account")
      );
    });

    it("returns result when execution state is Complete", async () => {
      const execution = { ReportExecutionState: "Complete", SomeData: "value" };
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValueOnce({ Result: [execution] });

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(result).toEqual({
        reportScheduleId: "sched-1",
        execution,
      });
    });

    it("returns downloadUrl when ReportDeliveries present", async () => {
      const execution = {
        ReportExecutionState: "Complete",
        ReportDeliveries: [{ DownloadURL: "https://files.ttd.com/report.csv" }],
      };
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValueOnce({ Result: [execution] });

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(result).toEqual({
        reportScheduleId: "sched-1",
        execution,
        downloadUrl: "https://files.ttd.com/report.csv",
      });
    });

    it("throws when execution state is Failed", async () => {
      const execution = { ReportExecutionState: "Failed", ErrorMessage: "bad query" };
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValueOnce({ Result: [execution] });

      const resultPromise = service.runReport(sampleReportConfig());
      const errorPromise = resultPromise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      const error = await errorPromise;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Report execution failed");
    });

    // Fleet review ttd REST #19: a cancelled execution never completes, so it
    // must end polling at once instead of running on to maxPollAttempts.
    it("stops polling and throws when the execution was Cancelled", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      httpClient.fetch.mockResolvedValue({ Result: [{ ReportExecutionState: "Cancelled" }] });

      const resultPromise = service.runReport(sampleReportConfig());
      const errorPromise = resultPromise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      const error = await errorPromise;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Report execution failed");
      expect((error as Error).message).toContain("Cancelled");
      // 1 schedule create + 1 status poll + 1 cleanup DELETE: no further polls after Cancelled.
      expect(httpClient.fetch).toHaveBeenCalledTimes(3);
      expect(httpClient.fetch.mock.calls[2][0]).toBe("/myreports/reportschedule/sched-1");
      expect(httpClient.fetch.mock.calls[2][2].method).toBe("DELETE");
    });

    it("throws when polling times out (MAX_POLL_ATTEMPTS = 60)", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });

      // All poll responses return "Pending" (never completes)
      httpClient.fetch.mockResolvedValue({
        Result: [{ ReportExecutionState: "Pending" }],
      });

      const resultPromise = service.runReport(sampleReportConfig());
      const errorPromise = resultPromise.catch((e: unknown) => e);

      await vi.runAllTimersAsync();

      const error = await errorPromise;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Report polling exceeded");
      expect((error as Error).message).toContain("60");
    });

    it("calls rateLimiter.consume for each request", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      // First poll: Pending, second poll: Complete
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Complete" }],
      });

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      await resultPromise;

      // 1 for runReport (schedule creation) + 2 for polls = 3 total
      expect(rateLimiter.consume).toHaveBeenCalledTimes(3);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });

    it("polls multiple times with delays between attempts", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-1" });
      // 3 polls: Pending, Pending, Complete
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Complete" }],
      });

      const resultPromise = service.runReport(sampleReportConfig());
      await vi.runAllTimersAsync();
      await resultPromise;

      // 1 schedule creation + 3 polls + 1 cleanup DELETE = 5 fetch calls
      expect(httpClient.fetch).toHaveBeenCalledTimes(5);
    });
  });

  // ==========================================================================
  // createReportSchedule
  // ==========================================================================

  describe("createReportSchedule", () => {
    it("calls POST to /myreports/reportschedule and returns reportScheduleId", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-new" });

      const result = await service.createReportSchedule(sampleReportConfig());

      expect(result).toEqual({ reportScheduleId: "sched-new" });
      const [path, , options] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/myreports/reportschedule");
      expect(options.method).toBe("POST");
    });

    it("consumes rate limiter once", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-rl" });

      await service.createReportSchedule(sampleReportConfig());

      expect(rateLimiter.consume).toHaveBeenCalledTimes(1);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });

    it("does not poll or sleep", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "sched-fast" });

      await service.createReportSchedule(sampleReportConfig());

      // Only one fetch call (no polling)
      expect(httpClient.fetch).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================================================
  // listReportSchedules
  // ==========================================================================

  describe("listReportSchedules", () => {
    it("calls POST /myreports/reportschedule/query", async () => {
      httpClient.fetch.mockResolvedValueOnce({ Result: [], TotalFilteredCount: 0 });
      const result = await service.listReportSchedules({});
      const [path, , options] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/myreports/reportschedule/query");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual({});
      expect(result).toEqual({ Result: [], TotalFilteredCount: 0 });
    });

    it("passes query body through", async () => {
      httpClient.fetch.mockResolvedValueOnce({ Result: [], TotalFilteredCount: 0 });
      const query = { PageSize: 10, PageStartIndex: 5 };
      await service.listReportSchedules(query);
      const [, , options] = httpClient.fetch.mock.calls[0];
      expect(JSON.parse(options.body)).toEqual(query);
    });

    it("consumes rate limiter once", async () => {
      httpClient.fetch.mockResolvedValueOnce({ Result: [] });
      await service.listReportSchedules({});
      expect(rateLimiter.consume).toHaveBeenCalledTimes(1);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });
  });

  // ==========================================================================
  // getReportSchedule
  // ==========================================================================

  describe("getReportSchedule", () => {
    it("calls GET /myreports/reportschedule/{id}", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "abc123" });
      const result = await service.getReportSchedule("abc123");
      const [path, , options] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/myreports/reportschedule/abc123");
      expect(options.method).toBe("GET");
      expect(result).toEqual({ ReportScheduleId: "abc123" });
    });

    it("consumes rate limiter once", async () => {
      httpClient.fetch.mockResolvedValueOnce({ ReportScheduleId: "x" });
      await service.getReportSchedule("x");
      expect(rateLimiter.consume).toHaveBeenCalledTimes(1);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });
  });

  // ==========================================================================
  // deleteReportSchedule
  // ==========================================================================

  describe("deleteReportSchedule", () => {
    it("calls DELETE /myreports/reportschedule/{id}", async () => {
      httpClient.fetch.mockResolvedValueOnce({});
      await service.deleteReportSchedule("abc123");
      const [path, , options] = httpClient.fetch.mock.calls[0];
      expect(path).toBe("/myreports/reportschedule/abc123");
      expect(options.method).toBe("DELETE");
    });

    it("consumes rate limiter once", async () => {
      httpClient.fetch.mockResolvedValueOnce({});
      await service.deleteReportSchedule("x");
      expect(rateLimiter.consume).toHaveBeenCalledTimes(1);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });
  });

  // ==========================================================================
  // checkReportExecution
  // ==========================================================================

  describe("checkReportExecution", () => {
    // Every check first looks up the schedule to resolve AdvertiserFilters,
    // then queries execution status.
    const mockScheduleLookup = () =>
      httpClient.fetch.mockResolvedValueOnce({
        AdvertiserFilters: ["adv-1"],
      });

    it("returns Pending state when execution is in progress", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });

      const result = await service.checkReportExecution("sched-1");

      expect(result.reportScheduleId).toBe("sched-1");
      expect(result.state).toBe("Pending");
      expect(result.downloadUrl).toBeUndefined();
    });

    it("returns Complete state with downloadUrl when deliveries present", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({
        Result: [
          {
            ReportExecutionState: "Complete",
            ReportDeliveries: [{ DownloadURL: "https://files.ttd.com/report.csv" }],
          },
        ],
      });

      const result = await service.checkReportExecution("sched-2");

      expect(result.state).toBe("Complete");
      expect(result.downloadUrl).toBe("https://files.ttd.com/report.csv");
      expect(result.execution).toHaveProperty("ReportExecutionState", "Complete");
    });

    it("returns Failed state", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Failed", ErrorMessage: "bad query" }],
      });

      const result = await service.checkReportExecution("sched-3");

      expect(result.state).toBe("Failed");
      expect(result.execution).toHaveProperty("ErrorMessage", "bad query");
    });

    it("returns Unknown state when no executions found", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({ Result: [] });

      const result = await service.checkReportExecution("sched-4");

      expect(result.state).toBe("Unknown");
      expect(result.execution).toEqual({});
    });

    it("consumes rate limiter once per call", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });

      await service.checkReportExecution("sched-5");

      // Two rate-limiter hits: one for schedule lookup, one for execution query.
      expect(rateLimiter.consume).toHaveBeenCalledTimes(2);
      expect(rateLimiter.consume).toHaveBeenCalledWith("ttd:client:test-client", 1);
    });

    it("makes two HTTP calls: schedule lookup + execution query", async () => {
      mockScheduleLookup();
      httpClient.fetch.mockResolvedValueOnce({
        Result: [{ ReportExecutionState: "Pending" }],
      });

      await service.checkReportExecution("sched-6");

      expect(httpClient.fetch).toHaveBeenCalledTimes(2);
    });
  });
});
