// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { SA360V2HttpClient } from "./sa360-v2-http-client.js";
import type { SA360AuthAdapter } from "../../auth/sa360-auth-adapter.js";
import type { RateLimiter } from "@cesteral/shared";
import {
  assertSafeDownloadUrl,
  fetchGuardedDownload,
  DEFAULT_REPORT_DOWNLOAD_TIMEOUT_MS,
  McpError,
  mapHttpStatusToJsonRpc,
} from "@cesteral/shared";
import type { RequestContext } from "@cesteral/shared";

/** Hosts that may receive the bearer token when downloading a report file. */
export const SA360_DOWNLOAD_HOST_SUFFIXES = ["googleapis.com"] as const;

/**
 * Column definition for SA360 v2 async reports.
 */
export interface ReportColumn {
  columnName: string;
  headerText?: string;
}

/**
 * Report request for SA360 v2 async reporting.
 */
export interface ReportRequest {
  reportType: string;
  columns: ReportColumn[];
  timeRange: { startDate: string; endDate: string };
  statisticsCurrency?: string;
  filters?: Array<{ column: { columnName: string }; operator: string; values: string[] }>;
  includeRemovedEntities?: boolean;
  reportScope: {
    agencyId: string;
    advertiserId?: string;
  };
  maxRowsPerFile?: number;
  downloadFormat?: string;
}

/**
 * Report status response from SA360 v2 API.
 */
export interface ReportStatus {
  id: string;
  isReportReady: boolean;
  rowCount?: number;
  files?: Array<{ url: string; byteCount?: string }>;
}

/**
 * SA360 v2 Async Reporting Service
 *
 * Handles async report lifecycle via the legacy DoubleClick Search v2 API:
 * - Submit report request → returns report ID
 * - Poll report status → returns ready/pending + file URLs
 * - Download report → returns CSV data
 */
export class SA360ReportingService {
  constructor(
    private readonly logger: Logger,
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: SA360V2HttpClient,
    private readonly authAdapter: SA360AuthAdapter
  ) {}

  /**
   * Submit an async report request.
   *
   * POST /reports
   * Returns: { id: string } (id is undefined when a 2xx answer carries none)
   */
  async submitReport(
    reportRequest: ReportRequest,
    context?: RequestContext
  ): Promise<{ id: string | undefined }> {
    // Keys must match the limiter's `sa360:*` pattern. These were `sa360v2:…`,
    // which matches nothing, so the v2 API was never throttled.
    await this.rateLimiter.consume(`sa360:v2:reports`);

    this.logger.debug(
      { reportType: reportRequest.reportType, agencyId: reportRequest.reportScope.agencyId },
      "Submitting SA360 async report"
    );

    const body = {
      reportType: reportRequest.reportType,
      columns: reportRequest.columns,
      timeRange: reportRequest.timeRange,
      statisticsCurrency: reportRequest.statisticsCurrency || "agency",
      reportScope: reportRequest.reportScope,
      maxRowsPerFile: reportRequest.maxRowsPerFile || 10000000,
      downloadFormat: reportRequest.downloadFormat || "csv",
      ...(reportRequest.filters && { filters: reportRequest.filters }),
      ...(reportRequest.includeRemovedEntities !== undefined && {
        includeRemovedEntities: reportRequest.includeRemovedEntities,
      }),
    };

    const result = await this.httpClient.fetch("/reports", context, {
      method: "POST",
      body: JSON.stringify(body),
    });

    // A 2xx whose body carries no string id does not confirm the submission; the
    // caller states that in its write outcome (#444) rather than failing here.
    const id = (result as { id?: unknown } | null | undefined)?.id;
    const reportId = typeof id === "string" && id.length > 0 ? id : undefined;
    this.logger.debug({ reportId }, "SA360 report submitted");
    return { id: reportId };
  }

  /**
   * Check the status of an async report.
   *
   * GET /reports/{reportId}
   * Returns: { id, isReportReady, rowCount?, files? }
   */
  async getReportStatus(reportId: string, context?: RequestContext): Promise<ReportStatus> {
    await this.rateLimiter.consume(`sa360:v2:reports`);

    this.logger.debug({ reportId }, "Checking SA360 report status");

    // reportId comes from the MCP client: encode it so "../" or "#" cannot move
    // the request to another path on the host.
    const result = await this.httpClient.fetch(`/reports/${encodeURIComponent(reportId)}`, context);

    const response = result as ReportStatus;
    return {
      id: response.id,
      isReportReady: response.isReportReady,
      rowCount: response.rowCount,
      files: response.files,
    };
  }

  /**
   * Download a report file by URL.
   *
   * GET {downloadUrl} with auth header
   * Returns: raw CSV string
   */
  async downloadReport(downloadUrl: string, context?: RequestContext): Promise<string> {
    // The URL comes from the MCP client and receives the user's Google bearer
    // token below, so only Google API hosts are allowed (report files are
    // served from www.googleapis.com/doubleclicksearch/v2/reports/...).
    assertSafeDownloadUrl(downloadUrl, {
      allowedHostSuffixes: SA360_DOWNLOAD_HOST_SUFFIXES,
      toolName: "sa360_download_report",
    });

    await this.rateLimiter.consume(`sa360:v2:reports`);

    this.logger.debug({ downloadUrl }, "Downloading SA360 report");

    // Download URLs are absolute Google storage URLs — bypass httpClient
    // to avoid baseUrl prepending and JSON parsing of CSV responses.
    // Redirects are followed by hand: each target must pass the same SSRF
    // checks, and the bearer token is dropped once a hop changes origin, on
    // every Node release (fleet review sa360 #3, cm360 #1).
    const accessToken = await this.authAdapter.getAccessToken();
    const response = await fetchGuardedDownload(downloadUrl, {
      timeoutMs: DEFAULT_REPORT_DOWNLOAD_TIMEOUT_MS,
      context,
      init: { headers: { Authorization: `Bearer ${accessToken}` } },
      toolName: "sa360_download_report",
    });

    if (!response.ok) {
      throw new McpError(
        mapHttpStatusToJsonRpc(response.status),
        `Failed to download SA360 report: ${response.status} ${response.statusText}`
      );
    }

    return response.text();
  }
}
