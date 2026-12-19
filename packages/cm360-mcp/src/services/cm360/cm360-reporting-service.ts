// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { CM360HttpClient } from "./cm360-http-client.js";
import type { RateLimiter } from "@cesteral/shared";
import {
  DEFAULT_REPORT_MAX_BACKOFF_MS,
  DEFAULT_REPORT_POLL_INTERVAL_MS,
  pollUntilComplete,
  ReportFailedError,
  type RequestContext,
} from "@cesteral/shared";
import {
  McpError,
  JsonRpcErrorCode,
  mapHttpStatusToJsonRpc,
  readErrorBody,
} from "@cesteral/shared";

/** What became of the report definition a blocking report call created. */
export interface CM360ReportCleanup {
  reportId: string;
  deleted: boolean;
  /** Why the delete failed, when it did. The report is then still in the profile. */
  error?: string;
}

export interface CM360RunReportResult {
  reportId: string;
  fileId: string;
  file: Record<string, unknown>;
  /** The report file's body, read before the report was deleted. */
  csvText: string;
  cleanup: CM360ReportCleanup;
}

/**
 * Put a failed cleanup on the error a report call is about to throw, so the
 * caller learns that a report was left behind as well as why the call failed.
 * A successful cleanup changes nothing.
 */
function withCleanupOutcome(error: unknown, cleanup: CM360ReportCleanup): unknown {
  if (cleanup.deleted) return error;
  const note = `The report ${cleanup.reportId} could not be deleted and is still in the profile (${cleanup.error}).`;
  if (error instanceof McpError) {
    return new McpError(
      error.code,
      `${error.message} ${note}`,
      { ...(error.data ?? {}), cleanup },
      { cause: error }
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new McpError(
    JsonRpcErrorCode.InternalError,
    `${message} ${note}`,
    { cleanup },
    {
      cause: error,
    }
  );
}

export interface CM360ReportConfig {
  name: string;
  type: string;
  criteria?: Record<string, unknown>;
  schedule?: Record<string, unknown>;
  delivery?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Rate limiting: reporting calls (create, run, status polls, schedules) draw
 * on the same per-user bucket as trafficking, `cm360:user:{quotaUser}`. CM360
 * counts one per-user quota across its whole API, so a separate reporting
 * bucket let one process send twice the default per user, and across the
 * fleet's assumed 10 instances that exceeds the corroborated 60/min per user
 * (platform-facts `cm360.rate_limit_default`). The cost is contention: a
 * running report's status polls and a bulk write by the same user now queue
 * behind each other. The limiter queues over-cap calls rather than rejecting
 * them, so `runReport`'s polls are paced down to the configured rate, and the
 * bulk capacity pre-check sees the polls already in the window.
 */
export class CM360ReportingService {
  constructor(
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: CM360HttpClient,
    private readonly logger: Logger,
    /** Per-user quota key segment — see `cm360QuotaUser`. */
    private readonly quotaUser: string,
    private readonly pollIntervalMs: number = DEFAULT_REPORT_POLL_INTERVAL_MS,
    private readonly maxPollAttempts: number = 60
  ) {}

  /**
   * Create a report, run it, poll until the file is ready and download it, all
   * inside this one call, then delete the report definition this call created.
   *
   * The delete runs whatever the outcome (owner ruling, 19 Dec 2026): after the
   * download, after a failed run or poll, and after a failed download. It only
   * ever deletes the report this call created, never one that was already in
   * the profile. A report is deleted only after its file has been read, because
   * the file belongs to the report. A failed delete is never swallowed: it is
   * returned as `cleanup` on success and attached to the error on failure, so
   * the caller can tell the user a report was left in the profile.
   *
   * The result carries the CSV body, not a download URL: the URL would stop
   * working once the report is deleted.
   */
  async runReport(
    profileId: string,
    config: CM360ReportConfig,
    context?: RequestContext
  ): Promise<CM360RunReportResult> {
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    // Step 1: Create report
    const report = (await this.httpClient.fetch(`/userprofiles/${profileId}/reports`, context, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    })) as Record<string, unknown>;

    const reportId = report.id as string;

    this.logger.info({ reportId, requestId: context?.requestId }, "CM360 report created");

    let result: Omit<CM360RunReportResult, "cleanup">;
    try {
      result = await this.runCreatedReport(profileId, reportId, context);
    } catch (error) {
      const cleanup = await this.deleteCreatedReport(profileId, reportId, context);
      throw withCleanupOutcome(error, cleanup);
    }
    const cleanup = await this.deleteCreatedReport(profileId, reportId, context);
    return { ...result, cleanup };
  }

  /** Run, poll and download a report this service just created. */
  private async runCreatedReport(
    profileId: string,
    reportId: string,
    context?: RequestContext
  ): Promise<Omit<CM360RunReportResult, "cleanup">> {
    // Step 2: Run report
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);
    const file = (await this.httpClient.fetch(
      `/userprofiles/${profileId}/reports/${reportId}/run`,
      context,
      { method: "POST" }
    )) as Record<string, unknown>;

    const fileId = file.id as string;

    this.logger.info(
      { reportId, fileId, requestId: context?.requestId },
      "CM360 report execution started — polling for results"
    );

    // Step 3: Poll for completion
    const completedFile = (await this.pollReportFile(
      profileId,
      reportId,
      fileId,
      context
    )) as Record<string, unknown>;

    const urls = completedFile.urls as Record<string, string> | undefined;
    const downloadUrl = urls?.apiUrl;
    if (!downloadUrl) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        "CM360 report is available but names no download URL",
        { reportId, fileId, file: completedFile }
      );
    }

    // Step 4: Download, before the report (and with it the file) is deleted
    const response = await this.downloadReportFile(downloadUrl, 30_000, context);
    if (!response.ok) {
      const errorBody = await readErrorBody(response);
      const detail = errorBody ? ` — ${errorBody.substring(0, 500)}` : "";
      throw new McpError(
        mapHttpStatusToJsonRpc(response.status),
        `Failed to download report: ${response.status} ${response.statusText}${detail}`,
        { reportId, fileId }
      );
    }
    const csvText = await response.text();

    return { reportId, fileId, file: completedFile, csvText };
  }

  /**
   * Delete a report this service created. Returns the outcome instead of
   * throwing, so a failed delete can neither mask the report's result nor the
   * original error; the callers put it in front of the user. The delete draws
   * its token from the per-user bucket like every other call (the limiter
   * queues, it never rejects), and a failure to draw one counts as a failed
   * delete.
   */
  private async deleteCreatedReport(
    profileId: string,
    reportId: string,
    context?: RequestContext
  ): Promise<CM360ReportCleanup> {
    try {
      await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);
      await this.httpClient.fetch(`/userprofiles/${profileId}/reports/${reportId}`, context, {
        method: "DELETE",
      });
      this.logger.info({ reportId, requestId: context?.requestId }, "CM360 report deleted");
      return { reportId, deleted: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { reportId, error: message, requestId: context?.requestId },
        "Failed to delete CM360 report after report run (left in profile)"
      );
      return { reportId, deleted: false, error: message };
    }
  }

  async createReport(
    profileId: string,
    config: CM360ReportConfig,
    context?: RequestContext,
    onDispatch?: () => void,
    onReportCreated?: () => void
  ): Promise<{ reportId: string; fileId: string }> {
    // The first request of the write is about to be drawn; a failure from here
    // on is no longer shown not to have sent it (#422).
    onDispatch?.();
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    const report = (await this.httpClient.fetch(`/userprofiles/${profileId}/reports`, context, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    })) as Record<string, unknown>;

    const reportId = report.id as string;
    // The report exists now: a failure of the run cannot show that nothing
    // was written (#493).
    onReportCreated?.();

    // Run it (non-blocking — don't poll)
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);
    const file = (await this.httpClient.fetch(
      `/userprofiles/${profileId}/reports/${reportId}/run`,
      context,
      { method: "POST" }
    )) as Record<string, unknown>;

    const fileId = file.id as string;

    this.logger.info(
      { reportId, fileId, requestId: context?.requestId },
      "CM360 report submitted (non-blocking)"
    );

    return { reportId, fileId };
  }

  async checkReportFile(
    profileId: string,
    reportId: string,
    fileId: string,
    context?: RequestContext
  ): Promise<{
    reportId: string;
    fileId: string;
    status: string;
    file: Record<string, unknown>;
    downloadUrl?: string;
  }> {
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    const file = (await this.httpClient.fetch(
      `/userprofiles/${profileId}/reports/${reportId}/files/${fileId}`,
      context
    )) as Record<string, unknown>;

    const status = (file.status as string) || "PROCESSING";
    const urls = file.urls as Record<string, string> | undefined;
    const downloadUrl = urls?.apiUrl;

    return { reportId, fileId, status, file, downloadUrl };
  }

  private async pollReportFile(
    profileId: string,
    reportId: string,
    fileId: string,
    context?: RequestContext
  ): Promise<unknown> {
    try {
      return await pollUntilComplete<Record<string, unknown>>({
        fetchStatus: async () => {
          await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);
          return (await this.httpClient.fetch(
            `/userprofiles/${profileId}/reports/${reportId}/files/${fileId}`,
            context
          )) as Record<string, unknown>;
        },
        isComplete: (file) => (file.status as string) === "REPORT_AVAILABLE",
        isFailed: (file) => {
          const s = file.status as string;
          return s === "FAILED" || s === "CANCELLED";
        },
        initialDelayMs: this.pollIntervalMs,
        maxDelayMs: DEFAULT_REPORT_MAX_BACKOFF_MS,
        maxAttempts: this.maxPollAttempts,
      });
    } catch (err) {
      if (err instanceof ReportFailedError) {
        const file = err.status as Record<string, unknown>;
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          `CM360 report ${String(file.status).toLowerCase()}`,
          { reportId, fileId, status: file.status, file }
        );
      }
      throw err;
    }
  }

  async downloadReportFile(
    downloadUrl: string,
    timeoutMs: number = 30_000,
    context?: RequestContext
  ): Promise<Response> {
    return this.httpClient.fetchRaw(downloadUrl, timeoutMs, context, {
      method: "GET",
    });
  }

  // ── Scheduling ────────────────────────────────────────────────────────────

  /**
   * Create a report with an embedded schedule (recurring or one-off with schedule).
   * CM360 schedules are stored as properties on the report resource itself.
   * Returns the reportId which serves as the schedule handle.
   */
  async createReportSchedule(
    profileId: string,
    config: CM360ReportConfig & { schedule: Record<string, unknown> },
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<{ reportId: string; reportName: string; schedule: Record<string, unknown> }> {
    onDispatch?.();
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    const report = (await this.httpClient.fetch(`/userprofiles/${profileId}/reports`, context, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    })) as Record<string, unknown>;

    this.logger.info(
      { reportId: report.id, requestId: context?.requestId },
      "CM360 scheduled report created"
    );

    return {
      reportId: report.id as string,
      reportName: report.name as string,
      schedule: (report.schedule as Record<string, unknown>) ?? config.schedule,
    };
  }

  /**
   * List CM360 reports that have an active schedule.
   */
  async listReportSchedules(
    profileId: string,
    options: { maxResults?: number; pageToken?: string } = {},
    context?: RequestContext
  ): Promise<{ reports: Record<string, unknown>[]; nextPageToken?: string }> {
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    const params = new URLSearchParams({ scope: "ALL" });
    if (options.maxResults) params.set("maxResults", String(options.maxResults));
    if (options.pageToken) params.set("pageToken", options.pageToken);

    const result = (await this.httpClient.fetch(
      `/userprofiles/${profileId}/reports?${params}`,
      context
    )) as Record<string, unknown>;

    const items = (result.items as Record<string, unknown>[]) ?? [];
    // Return only reports that have a schedule object
    const scheduled = items.filter(
      (r) => r.schedule && (r.schedule as Record<string, unknown>).active !== false
    );

    return {
      reports: scheduled,
      nextPageToken: result.nextPageToken as string | undefined,
    };
  }

  /**
   * Delete a CM360 report (and its schedule).
   */
  async deleteReportSchedule(
    profileId: string,
    reportId: string,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<void> {
    onDispatch?.();
    await this.rateLimiter.consume(`cm360:user:${this.quotaUser}`);

    await this.httpClient.fetch(`/userprofiles/${profileId}/reports/${reportId}`, context, {
      method: "DELETE",
    });

    this.logger.info({ reportId, requestId: context?.requestId }, "CM360 scheduled report deleted");
  }
}
