// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * BidManagerService - Core service for Bid Manager API v2 interactions
 *
 * Handles query creation, execution, polling, and report fetching.
 * Implements the async report generation flow:
 * Create Query → Run Query → Poll for Completion → Fetch CSV → Parse Results
 */

import type { Logger } from "pino";
import type { AppConfig } from "../../config/index.js";
import type { BidManagerClient } from "./client.js";
import { parseBidManagerReport } from "./report-parser.js";
import {
  delay,
  pollUntilComplete,
  ReportTimeoutError,
  ReportFailedError,
  ReportAbortedError,
  ReportingError,
  mapReportingError,
  McpError,
  JsonRpcErrorCode,
  type ReportingErrorData,
  type RateLimiter,
} from "@cesteral/shared";
import {
  QueryCreationError,
  QueryExecutionError,
  ReportGenerationError,
  ReportFetchError,
  BidManagerError,
  RetryExhaustedError,
  ReportWallTimeExceededError,
} from "../../utils/errors/bid-manager-errors.js";
import {
  parseCSVToDeliveryMetrics,
  parseCSVToHistoricalData,
  calculatePerformanceMetrics,
} from "./report-parser.js";
import type {
  DeliveryMetrics,
  HistoricalDataPoint,
  PacingStatus,
  GetDeliveryMetricsInput,
  GetHistoricalMetricsInput,
  GetPacingStatusInput,
  QuerySpec,
  ReportMetadata,
  DateObject,
  ExponentialBackoffConfig,
} from "./types.js";
import { safeDivide, round } from "../../utils/math.js";
import { daysBetween } from "../../utils/date.js";
import { withBidManagerApiSpan } from "../../utils/platform.js";
import { classifyReportError, isNetworkError } from "./retry-policy.js";
import {
  DEFAULT_REPORT_SYNC_MAX_WALL_TIME_MS,
  REPORT_POLL_BACKOFF_MULTIPLIER,
} from "./report-timing.js";

/** What became of the saved query a report call created. */
export interface QueryCleanup {
  queryId: string;
  deleted: boolean;
  /** Why the delete failed, when it did. The query is then still in the account. */
  error?: string;
}

/** Options accepted by {@link BidManagerService.executeQueryWithRetry}. */
export interface ExecuteQueryOptions {
  maxRetries?: number;
  retryCooldownMs?: number;
  backoffConfig?: Partial<ExponentialBackoffConfig>;
  /**
   * Called as soon as `queries.create` returns an ID — before any later step
   * can fail — so the caller can delete the saved query whatever happens next.
   */
  onQueryCreated?: (queryId: string) => void;
  /**
   * Called once the saved query's delete has been tried, with its outcome, on
   * success and on failure of the report alike. A failed delete is logged and
   * never masks the report, so this is how a tool tells the user that a query
   * was left in the account.
   */
  onCleanup?: (cleanup: QueryCleanup) => void;
  /**
   * Wall-time cap on the whole create → run → poll → retry loop, in ms.
   * Omitted: `reportSyncMaxWallTimeMs` (a synchronous tool call). `null`:
   * uncapped — only for the async task tool, whose task TTL is sized from the
   * full worst-case run (`computeWorstCaseReportDurationMs`).
   *
   * Every sleep (the poll delays and the retry cooldown) ends at the cap, and
   * nothing new is sent after it; an HTTP call already in flight (and its
   * rate-limiter wait) is allowed to finish, so the overshoot is one request.
   */
  maxWallTimeMs?: number | null;
}

/** Options a report-running public method passes through to the run. */
export type ReportRunOptions = Pick<ExecuteQueryOptions, "maxWallTimeMs" | "onCleanup">;

/** Resolves after `ms`, or as soon as `signal` aborts (never rejects). */
function sleepUntil(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return delay(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** An AbortSignal that fires after `ms`; no signal at all when uncapped. */
function startWallTimeCap(ms: number | null): {
  signal?: AbortSignal;
  expired: () => boolean;
  dispose: () => void;
} {
  if (ms === null) return { expired: () => false, dispose: () => {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    expired: () => controller.signal.aborted,
    dispose: () => clearTimeout(timer),
  };
}

/**
 * Parse date string (YYYY-MM-DD) to DateObject
 */
function parseDateString(dateStr: string): DateObject {
  const [year, month, day] = dateStr.split("-").map(Number);
  return { year, month, day };
}

/**
 * Get today's date as YYYY-MM-DD string
 */
function getTodayString(): string {
  const today = new Date();
  return today.toISOString().split("T")[0];
}

/**
 * Put a failed query delete on the error a report call is about to throw, so
 * the caller learns that a saved query was left in the account as well as why
 * the call failed. A successful delete, or no query at all, changes nothing.
 */
function withQueryCleanupOutcome(error: unknown, cleanup: QueryCleanup | undefined): unknown {
  if (!cleanup || cleanup.deleted) return error;
  const note = `The saved query ${cleanup.queryId} could not be deleted and is still in the account (${cleanup.error}).`;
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

export class BidManagerService {
  /**
   * Constructor accepts a pre-initialized Bid Manager API client.
   * The client is created per-session by the SessionServiceStore using
   * the user-provided GoogleAuthAdapter.
   */
  constructor(
    private config: AppConfig,
    private logger: Logger,
    private client: BidManagerClient,
    private rateLimiter?: RateLimiter
  ) {}

  /**
   * Create a Bid Manager query
   */
  async createQuery(spec: QuerySpec): Promise<{ queryId: string }> {
    this.logger.info({ title: spec.metadata.title }, "Creating Bid Manager query");

    // Outside the try: a local rate-limit refusal must surface as the
    // RateLimited McpError it is (the request was never sent), not be
    // re-wrapped as a creation failure.
    await this.rateLimiter?.consume("bidmanager:global");
    try {
      const response = await this.client.queries.create({
        requestBody: {
          metadata: {
            title: spec.metadata.title,
            dataRange: {
              range: spec.metadata.dataRange.range,
              customStartDate: spec.metadata.dataRange.customStartDate,
              customEndDate: spec.metadata.dataRange.customEndDate,
            },
            format: spec.metadata.format || "CSV",
          },
          params: {
            type: spec.params.type,
            groupBys: spec.params.groupBys,
            metrics: spec.params.metrics,
            filters: spec.params.filters?.map((f) => ({
              type: f.type,
              value: f.value,
            })),
          },
        },
      });

      const queryId = response.data.queryId;
      if (!queryId) {
        throw new QueryCreationError("No queryId returned from API");
      }

      this.logger.info({ queryId }, "Query created successfully");
      return { queryId };
    } catch (error) {
      if (error instanceof QueryCreationError) {
        throw error;
      }
      this.logger.error({ error }, "Failed to create query");
      throw new QueryCreationError(error instanceof Error ? error.message : String(error), error);
    }
  }

  /**
   * Run a Bid Manager query to generate a report
   */
  async runQuery(queryId: string): Promise<{ reportId: string }> {
    this.logger.info({ queryId }, "Running Bid Manager query");

    await this.rateLimiter?.consume("bidmanager:global");
    try {
      const response = await this.client.queries.run({ queryId });

      const reportId = response.data.key?.reportId;
      if (!reportId) {
        throw new QueryExecutionError(queryId, "No reportId returned from API");
      }

      this.logger.info({ queryId, reportId }, "Query execution started");
      return { reportId };
    } catch (error) {
      if (error instanceof QueryExecutionError) {
        throw error;
      }
      this.logger.error({ error, queryId }, "Failed to run query");
      throw new QueryExecutionError(
        queryId,
        error instanceof Error ? error.message : String(error),
        error
      );
    }
  }

  /**
   * Get report status
   */
  async getReportStatus(queryId: string, reportId: string): Promise<ReportMetadata> {
    await this.rateLimiter?.consume("bidmanager:global");
    try {
      const response = await this.client.queries.reports.get({ queryId, reportId });

      return {
        status: {
          state: (response.data.metadata?.status?.state as any) || "QUEUED",
          format: response.data.metadata?.status?.format ?? undefined,
        },
        googleCloudStoragePath: response.data.metadata?.googleCloudStoragePath ?? undefined,
      };
    } catch (error) {
      this.logger.error({ error, queryId, reportId }, "Failed to get report status");
      const mapped = mapReportingError(error, "dbm");
      // A GET that never got a response is as transient as a 5xx, but the
      // shared mapper only looks at HTTP statuses.
      if (!mapped.retryable && isNetworkError(error)) {
        throw new ReportingError(mapped.message, {
          ...(mapped.data as ReportingErrorData),
          retryable: true,
        });
      }
      throw mapped;
    }
  }

  /**
   * Delete a saved query. Per the Bid Manager v2 discovery document,
   * `queries.delete` "Deletes an existing query as well as its generated
   * reports" — so it must only run after the report file has been downloaded.
   */
  async deleteQuery(queryId: string): Promise<void> {
    await this.client.queries.delete({ queryId });
    this.logger.info({ queryId }, "Deleted Bid Manager query");
  }

  /**
   * Cleanup: every tool call creates a saved query in the user's DV360
   * account, which used to be left behind forever. A failure is logged and
   * returned, never thrown, so it can neither mask the report result nor the
   * original error; the callers surface it (owner ruling, 19 Dec 2026). Deliberately
   * not routed through the local rate limiter — a cleanup the limiter could
   * veto would leak exactly the query it exists to remove; DELETE is
   * idempotent, so gaxios' own retry (429/5xx) covers it.
   */
  private async deleteQueryReportingOutcome(queryId: string): Promise<QueryCleanup> {
    try {
      await this.deleteQuery(queryId);
      return { queryId, deleted: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { queryId, error: message },
        "Failed to delete Bid Manager query after report run (left in account)"
      );
      return { queryId, deleted: false, error: message };
    }
  }

  /**
   * Create → run → poll → download, then delete the saved query whatever the
   * outcome. The download happens before the delete because deleting a query
   * also deletes its reports. The outcome of the delete goes to
   * `options.onCleanup`; when the report itself failed and the query could not
   * be deleted either, the error that is thrown says so.
   */
  private async runReportAndFetch(
    spec: QuerySpec,
    options?: ExecuteQueryOptions
  ): Promise<{ csv: string; queryId: string; reportId: string }> {
    let createdQueryId: string | undefined;
    const cleanUp = async (): Promise<QueryCleanup | undefined> => {
      if (!createdQueryId) return undefined;
      const cleanup = await this.deleteQueryReportingOutcome(createdQueryId);
      options?.onCleanup?.(cleanup);
      return cleanup;
    };
    let outcome: { csv: string; queryId: string; reportId: string };
    try {
      const result = await this.executeQueryWithRetry(spec, {
        ...options,
        onQueryCreated: (id) => {
          createdQueryId = id;
          options?.onQueryCreated?.(id);
        },
      });
      const csv = await this.fetchReportData(result.gcsPath);
      outcome = { csv, queryId: result.queryId, reportId: result.reportId };
    } catch (error) {
      throw withQueryCleanupOutcome(error, await cleanUp());
    }
    await cleanUp();
    return outcome;
  }

  /**
   * Poll for report completion with exponential backoff via shared pollUntilComplete.
   *
   * Authentication or transport errors propagate immediately (no silent retries).
   */
  async pollForCompletion(
    queryId: string,
    reportId: string,
    options?: Partial<ExponentialBackoffConfig>,
    signal?: AbortSignal
  ): Promise<ReportMetadata> {
    const config: ExponentialBackoffConfig = {
      initialDelayMs: options?.initialDelayMs ?? this.config.reportPollInitialDelayMs ?? 2000,
      maxDelayMs: options?.maxDelayMs ?? this.config.reportPollMaxDelayMs ?? 60000,
      maxRetries: options?.maxRetries ?? this.config.reportPollMaxRetries ?? 10,
      backoffMultiplier: options?.backoffMultiplier ?? REPORT_POLL_BACKOFF_MULTIPLIER,
    };

    this.logger.info({ queryId, reportId, config }, "Starting exponential backoff polling");

    // Sleep before the first fetch — a report is never ready immediately.
    // An aborted `signal` (the wall-time cap) cuts every sleep short, and
    // `pollUntilComplete` then throws ReportAbortedError before fetching.
    await sleepUntil(config.initialDelayMs, signal);

    try {
      return await pollUntilComplete<ReportMetadata>({
        signal,
        fetchStatus: () => this.getReportStatus(queryId, reportId),
        isComplete: (r) => r.status.state === "DONE",
        isFailed: (r) => r.status.state === "FAILED",
        initialDelayMs: config.initialDelayMs,
        maxDelayMs: config.maxDelayMs,
        maxAttempts: config.maxRetries,
        backoffFactor: config.backoffMultiplier,
      });
    } catch (error) {
      if (error instanceof ReportFailedError) {
        // v2 `ReportStatus` is { state, format, finishTime }: there is no
        // failure-reason field, so say so rather than passing the file format
        // off as the reason ("generation failed: CSV").
        throw new ReportGenerationError(
          queryId,
          reportId,
          "Bid Manager reported state FAILED (the v2 API returns no failure reason)"
        );
      }
      throw error;
    }
  }

  /**
   * Continue a previously started query
   *
   * Checks if an existing report is still valid (DONE, RUNNING, QUEUED).
   * If not valid or no reportId provided, re-runs the query.
   */
  async continueQuery(
    queryId: string,
    reportId?: string
  ): Promise<{ reportId: string; isNewRun: boolean }> {
    this.logger.info({ queryId, existingReportId: reportId }, "Attempting to continue query");

    // If we have a reportId, check its status first. A failed status read is
    // propagated rather than treated as "start a new run": not knowing the
    // report's state is no reason to POST queries.run again.
    if (reportId) {
      const report = await this.getReportStatus(queryId, reportId);
      const state = report.status.state;

      if (state === "DONE" || state === "RUNNING" || state === "QUEUED") {
        this.logger.info({ queryId, reportId, status: state }, "Existing report still valid");
        return { reportId, isNewRun: false };
      }

      this.logger.info(
        { queryId, reportId, status: state },
        "Existing report not usable, will re-run query"
      );
    }

    // Run the query again
    const result = await this.runQuery(queryId);
    return { reportId: result.reportId, isNewRun: true };
  }

  /**
   * Execute a query with automatic retry and continuation
   *
   * Handles the complete query lifecycle with resilience:
   * - Creates query on first attempt
   * - Runs query and polls with exponential backoff
   * - On a *retryable* failure (see `classifyReportError`), retries with
   *   query continuation (reuses queryId, resumes a still-running report)
   * - Any other failure is thrown unchanged on the attempt it happens
   * - Configurable retry count and cooldown between retries
   *
   * Does not delete the saved query — callers that fetch the report go
   * through `runReportAndFetch`, which does.
   *
   * @returns Object with GCS path, queryId, and reportId from the completed report
   */
  async executeQueryWithRetry(
    spec: QuerySpec,
    options?: ExecuteQueryOptions
  ): Promise<{ gcsPath: string; queryId: string; reportId: string }> {
    return withBidManagerApiSpan("executeQueryWithRetry", undefined, async () => {
      return this.executeQueryWithRetryInner(spec, options);
    });
  }

  private async executeQueryWithRetryInner(
    spec: QuerySpec,
    options?: ExecuteQueryOptions
  ): Promise<{ gcsPath: string; queryId: string; reportId: string }> {
    const maxRetries = options?.maxRetries ?? this.config.reportQueryRetries ?? 3;
    const retryCooldownMs = options?.retryCooldownMs ?? this.config.reportRetryCooldownMs ?? 60000;
    const maxWallTimeMs =
      options?.maxWallTimeMs === undefined
        ? (this.config.reportSyncMaxWallTimeMs ?? DEFAULT_REPORT_SYNC_MAX_WALL_TIME_MS)
        : options.maxWallTimeMs;
    const cap = startWallTimeCap(maxWallTimeMs);
    try {
      return await this.runQueryAttempts(spec, options, maxRetries, retryCooldownMs, {
        ...cap,
        maxWallTimeMs,
      });
    } finally {
      cap.dispose();
    }
  }

  private async runQueryAttempts(
    spec: QuerySpec,
    options: ExecuteQueryOptions | undefined,
    maxRetries: number,
    retryCooldownMs: number,
    cap: { signal?: AbortSignal; expired: () => boolean; maxWallTimeMs: number | null }
  ): Promise<{ gcsPath: string; queryId: string; reportId: string }> {
    let queryId: string | undefined;
    let reportId: string | undefined;
    let lastError: Error | undefined;
    let lastStatus: string | undefined;

    const wallTimeExceeded = (attempts: number) =>
      new ReportWallTimeExceededError(cap.maxWallTimeMs ?? 0, {
        queryId,
        reportId,
        attempts,
        lastError,
        lastStatus,
      });

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // Nothing new is sent once the cap has passed (a cooldown cut short by
      // it lands here).
      if (cap.expired()) throw wallTimeExceeded(attempt);
      try {
        this.logger.info(
          {
            attempt: attempt + 1,
            maxRetries,
            existingQueryId: queryId,
            existingReportId: reportId,
          },
          "Query execution attempt"
        );

        // Create query on first attempt
        if (!queryId) {
          const createResult = await this.createQuery(spec);
          queryId = createResult.queryId;
          options?.onQueryCreated?.(queryId);
        }

        // Run or continue query
        const continueResult = await this.continueQuery(queryId, reportId);
        reportId = continueResult.reportId;

        if (continueResult.isNewRun) {
          this.logger.debug({ queryId, reportId }, "Started new query run");
        } else {
          this.logger.debug({ queryId, reportId }, "Continuing existing query run");
        }

        // Poll for completion with exponential backoff
        const report = await this.pollForCompletion(
          queryId,
          reportId,
          options?.backoffConfig,
          cap.signal
        );

        lastStatus = report.status.state;

        if (!report.googleCloudStoragePath) {
          throw new ReportFetchError("No GCS path in completed report", undefined);
        }

        this.logger.info(
          { queryId, reportId, attempts: attempt + 1 },
          "Query executed successfully"
        );

        return { gcsPath: report.googleCloudStoragePath, queryId, reportId };
      } catch (error) {
        // The cap cut polling short: say so, rather than a bare "polling
        // aborted". The report had not finished as of the last poll.
        if (error instanceof ReportAbortedError && cap.expired()) {
          throw wallTimeExceeded(attempt + 1);
        }

        lastError = error instanceof Error ? error : new Error(String(error));

        // Capture last status for error reporting
        if (error instanceof ReportTimeoutError) {
          lastStatus = "TIMEOUT";
        } else if (error instanceof ReportGenerationError) {
          lastStatus = "FAILED";
        } else {
          lastStatus = undefined;
        }

        const decision = classifyReportError(error);

        this.logger.warn(
          {
            error: lastError.message,
            queryId,
            reportId,
            attempt: attempt + 1,
            maxRetries,
            lastStatus,
            retryable: decision.retryable,
            reason: decision.reason,
          },
          "Query execution attempt failed"
        );

        // A failure another attempt cannot fix (4xx, auth, validation) — or a
        // POST whose outcome is ambiguous — is surfaced unchanged, with its
        // own message and code, instead of being retried into a Timeout.
        if (!decision.retryable) {
          throw error;
        }

        // If this is not the last attempt, wait before retrying
        if (attempt < maxRetries - 1) {
          if (cap.expired()) throw wallTimeExceeded(attempt + 1);
          this.logger.info(
            { cooldownMs: retryCooldownMs, nextAttempt: attempt + 2 },
            "Waiting before retry with continuation"
          );
          await sleepUntil(retryCooldownMs, cap.signal);
        }
      }
    }

    throw new RetryExhaustedError(maxRetries, {
      queryId,
      reportId,
      lastError,
      lastStatus,
    });
  }

  /**
   * Fetch report data from GCS path (signed URL)
   */
  async fetchReportData(gcsPath: string): Promise<string> {
    return withBidManagerApiSpan("fetchReportData", undefined, async () => {
      return this.fetchReportDataInner(gcsPath);
    });
  }

  private async fetchReportDataInner(gcsPath: string): Promise<string> {
    this.logger.info({ gcsPath: gcsPath.substring(0, 100) + "..." }, "Fetching report data");

    try {
      const response = await fetch(gcsPath);

      if (!response.ok) {
        throw new ReportFetchError(`HTTP ${response.status}: ${response.statusText}`, gcsPath);
      }

      const data = await response.text();
      this.logger.info({ bytes: data.length }, "Report data fetched successfully");

      return data;
    } catch (error) {
      if (error instanceof ReportFetchError) {
        throw error;
      }
      this.logger.error({ error }, "Failed to fetch report data");
      throw new ReportFetchError(
        error instanceof Error ? error.message : String(error),
        gcsPath,
        error
      );
    }
  }

  /**
   * Create and run a query, poll for completion, fetch and parse results
   *
   * Uses executeQueryWithRetry for automatic retry with exponential backoff
   * and query continuation on failure.
   */
  async getDeliveryMetrics(
    params: GetDeliveryMetricsInput,
    runOptions?: ReportRunOptions
  ): Promise<DeliveryMetrics> {
    return withBidManagerApiSpan("getDeliveryMetrics", undefined, async () => {
      return this.getDeliveryMetricsInner(params, runOptions);
    });
  }

  private async getDeliveryMetricsInner(
    params: GetDeliveryMetricsInput,
    runOptions?: ReportRunOptions
  ): Promise<DeliveryMetrics> {
    this.logger.info(
      { advertiserId: params.advertiserId, campaignId: params.campaignId },
      "Getting delivery metrics"
    );

    // Create query specification
    const querySpec: QuerySpec = {
      metadata: {
        title: `Delivery metrics for campaign ${params.campaignId}`,
        dataRange: {
          range: "CUSTOM_DATES",
          customStartDate: parseDateString(params.startDate),
          customEndDate: parseDateString(params.endDate),
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_MEDIA_PLAN", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
          "METRIC_TOTAL_CONVERSIONS",
          "METRIC_REVENUE_ADVERTISER",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: params.advertiserId },
          { type: "FILTER_MEDIA_PLAN", value: params.campaignId },
        ],
      },
    };

    // Execute with retry and exponential backoff; the saved query is deleted afterwards
    const { csv: csvData } = await this.runReportAndFetch(querySpec, runOptions);
    const metrics = parseCSVToDeliveryMetrics(csvData);

    this.logger.info(
      { advertiserId: params.advertiserId, campaignId: params.campaignId, metrics },
      "Delivery metrics retrieved successfully"
    );

    return metrics;
  }

  /**
   * Get historical metrics with daily breakdown
   *
   * Uses executeQueryWithRetry for automatic retry with exponential backoff
   * and query continuation on failure.
   */
  async getHistoricalMetrics(
    params: GetHistoricalMetricsInput,
    runOptions?: ReportRunOptions
  ): Promise<HistoricalDataPoint[]> {
    return withBidManagerApiSpan("getHistoricalMetrics", undefined, async () => {
      return this.getHistoricalMetricsInner(params, runOptions);
    });
  }

  private async getHistoricalMetricsInner(
    params: GetHistoricalMetricsInput,
    runOptions?: ReportRunOptions
  ): Promise<HistoricalDataPoint[]> {
    this.logger.info(
      {
        advertiserId: params.advertiserId,
        campaignId: params.campaignId,
        granularity: params.granularity,
      },
      "Getting historical metrics"
    );

    // Determine groupBy based on granularity
    const timeGroupBy =
      params.granularity === "weekly"
        ? ("FILTER_WEEK" as const)
        : params.granularity === "monthly"
          ? ("FILTER_MONTH" as const)
          : ("FILTER_DATE" as const);

    const querySpec: QuerySpec = {
      metadata: {
        title: `Historical metrics for campaign ${params.campaignId}`,
        dataRange: {
          range: "CUSTOM_DATES",
          customStartDate: parseDateString(params.startDate),
          customEndDate: parseDateString(params.endDate),
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: [timeGroupBy, "FILTER_MEDIA_PLAN", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
          "METRIC_TOTAL_CONVERSIONS",
          "METRIC_REVENUE_ADVERTISER",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: params.advertiserId },
          { type: "FILTER_MEDIA_PLAN", value: params.campaignId },
        ],
      },
    };

    // Execute with retry and exponential backoff; the saved query is deleted afterwards
    const { csv: csvData } = await this.runReportAndFetch(querySpec, runOptions);
    const historicalData = parseCSVToHistoricalData(csvData, timeGroupBy);

    this.logger.info(
      {
        advertiserId: params.advertiserId,
        campaignId: params.campaignId,
        dataPoints: historicalData.length,
      },
      "Historical metrics retrieved successfully"
    );

    return historicalData;
  }

  /**
   * Calculate pacing status for a campaign
   *
   * Returns basic pacing metrics and status. For advanced pacing optimization
   * with feedback loops, use the cesteral-mcp optimization server.
   */
  async getPacingStatus(
    params: GetPacingStatusInput,
    runOptions?: ReportRunOptions
  ): Promise<PacingStatus> {
    return withBidManagerApiSpan("getPacingStatus", undefined, async () => {
      return this.getPacingStatusInner(params, runOptions);
    });
  }

  private async getPacingStatusInner(
    params: GetPacingStatusInput,
    runOptions?: ReportRunOptions
  ): Promise<PacingStatus> {
    this.logger.info(
      { advertiserId: params.advertiserId, campaignId: params.campaignId },
      "Getting pacing status"
    );

    const today = getTodayString();
    const flightStartDate = params.flightStartDate;
    const flightEndDate = params.flightEndDate;

    // A flight that has not started has nothing to pace, and querying
    // [flightStart, today] would send a reversed date range.
    if (flightStartDate > today) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `The flight starts on ${flightStartDate}, after today (${today} UTC); there is no delivery to pace yet.`
      );
    }

    // Determine the effective end date for metrics (either today or flight end, whichever is earlier)
    const effectiveEndDate = today < flightEndDate ? today : flightEndDate;

    // Get delivery metrics from flight start to effective end date
    const metrics = await this.getDeliveryMetrics(
      {
        advertiserId: params.advertiserId,
        campaignId: params.campaignId,
        startDate: flightStartDate,
        endDate: effectiveEndDate,
      },
      runOptions
    );

    // Calculate pacing using safe math utilities
    const totalDays = daysBetween(flightStartDate, flightEndDate) + 1;
    const daysPassed = daysBetween(flightStartDate, effectiveEndDate) + 1;
    const daysRemaining = Math.max(0, totalDays - daysPassed);

    // Use safe division to avoid NaN/Infinity
    const expectedDeliveryPercent = round(safeDivide(daysPassed, totalDays, 0) * 100, 2);
    const actualDeliveryPercent = round(safeDivide(metrics.spend, params.budgetTotal, 0) * 100, 2);
    const pacingRatio = round(safeDivide(actualDeliveryPercent, expectedDeliveryPercent, 0), 4);

    // Simple inline status determination (advanced optimization logic lives in cesteral-mcp)
    let status: "ON_PACE" | "AHEAD" | "BEHIND" | "SEVERELY_BEHIND";
    if (pacingRatio >= 0.95 && pacingRatio <= 1.05) {
      status = "ON_PACE";
    } else if (pacingRatio > 1.05) {
      status = "AHEAD";
    } else if (pacingRatio >= 0.8) {
      status = "BEHIND";
    } else {
      status = "SEVERELY_BEHIND";
    }

    // Project end spend using safe division
    const dailySpendRate = safeDivide(metrics.spend, daysPassed, 0);
    const projectedEndSpend = round(metrics.spend + dailySpendRate * daysRemaining, 2);

    const pacingStatus: PacingStatus = {
      advertiserId: params.advertiserId,
      campaignId: params.campaignId,
      budgetTotal: params.budgetTotal,
      spendToDate: metrics.spend,
      expectedDeliveryPercent,
      actualDeliveryPercent,
      pacingRatio,
      status,
      daysRemaining,
      projectedEndSpend,
    };

    this.logger.info(
      { advertiserId: params.advertiserId, campaignId: params.campaignId, pacingStatus },
      "Pacing status calculated"
    );

    return pacingStatus;
  }

  /**
   * Get performance metrics (delivery + calculated KPIs)
   */
  async getPerformanceMetrics(
    params: GetDeliveryMetricsInput,
    runOptions?: ReportRunOptions
  ): Promise<ReturnType<typeof calculatePerformanceMetrics>> {
    return withBidManagerApiSpan("getPerformanceMetrics", undefined, async () => {
      const delivery = await this.getDeliveryMetrics(params, runOptions);
      return calculatePerformanceMetrics(delivery);
    });
  }

  /**
   * Execute a custom query with user-specified filters, metrics, and groupBys
   *
   * This method accepts dynamic parameters allowing flexible query construction
   * for any combination of Bid Manager API filters and metrics.
   *
   * `runOptions.maxWallTimeMs`: omit for a synchronous call (capped at
   * `reportSyncMaxWallTimeMs`); `null` only from the async task tool.
   */
  async executeCustomQuery(
    params_: {
      reportType: string;
      groupBys: string[];
      metrics: string[];
      filters?: Array<{ type: string; value: string }>;
      dateRange: { preset?: string; startDate?: string; endDate?: string };
    },
    runOptions?: ReportRunOptions
  ): Promise<{
    queryId: string;
    reportId: string;
    status: string;
    rowCount: number;
    columns: string[];
    data: Record<string, unknown>[];
  }> {
    return withBidManagerApiSpan("executeCustomQuery", undefined, async () => {
      return this.executeCustomQueryInner(params_, runOptions);
    });
  }

  private async executeCustomQueryInner(
    params: {
      reportType: string;
      groupBys: string[];
      metrics: string[];
      filters?: Array<{ type: string; value: string }>;
      dateRange: { preset?: string; startDate?: string; endDate?: string };
    },
    runOptions?: ReportRunOptions
  ): Promise<{
    queryId: string;
    reportId: string;
    status: string;
    rowCount: number;
    columns: string[];
    data: Record<string, unknown>[];
  }> {
    this.logger.info(
      {
        reportType: params.reportType,
        groupBysCount: params.groupBys.length,
        metricsCount: params.metrics.length,
        filtersCount: params.filters?.length || 0,
      },
      "Executing custom query"
    );

    // Build date range config
    let dataRangeConfig: QuerySpec["metadata"]["dataRange"];

    if (params.dateRange.preset) {
      // Use preset range
      dataRangeConfig = {
        range: params.dateRange.preset as "LAST_7_DAYS" | "LAST_30_DAYS" | "MONTH_TO_DATE",
      };
    } else if (params.dateRange.startDate && params.dateRange.endDate) {
      // Use custom date range
      dataRangeConfig = {
        range: "CUSTOM_DATES",
        customStartDate: parseDateString(params.dateRange.startDate),
        customEndDate: parseDateString(params.dateRange.endDate),
      };
    } else {
      throw new BidManagerError("Invalid dateRange: provide either preset or startDate/endDate");
    }

    // Build query specification with user-provided parameters
    // Note: Types are cast because we accept strings for flexibility
    // Validation happens at the tool level before calling this method
    const querySpec: QuerySpec = {
      metadata: {
        title: `Custom query - ${new Date().toISOString()}`,
        dataRange: dataRangeConfig,
        format: "CSV",
      },
      params: {
        type: params.reportType as QuerySpec["params"]["type"],
        groupBys: params.groupBys as QuerySpec["params"]["groupBys"],
        metrics: params.metrics as QuerySpec["params"]["metrics"],
        filters: params.filters as QuerySpec["params"]["filters"],
      },
    };

    // Execute with retry and exponential backoff; the saved query is deleted afterwards
    const queryResult = await this.runReportAndFetch(querySpec, runOptions);
    const csvData = queryResult.csv;

    // Data rows only: the totals row and metadata footer are not data.
    const { headers, rows: records } = parseBidManagerReport(csvData);

    this.logger.info(
      { rowCount: records.length, columnsCount: headers.length },
      "Custom query completed"
    );

    return {
      queryId: queryResult.queryId,
      reportId: queryResult.reportId,
      status: "DONE",
      rowCount: records.length,
      columns: headers,
      data: records,
    };
  }
}
