// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { MetaGraphApiClient } from "./meta-graph-api-client.js";
import { nextPageCursor } from "./paging.js";
import type { RateLimiter } from "@cesteral/shared";
import type { RequestContext } from "@cesteral/shared";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { Logger } from "pino";
import { consumeMetaUserQuota, normalizeMetaAdAccountId } from "./rate-limit-keys.js";

function withExtraFields(fields: string, extra: string[] = []): string {
  const named = new Set(fields.split(",").map((field) => field.trim()));
  return [fields, ...extra.filter((field) => !named.has(field))].join(",");
}

/**
 * A report below the account level returns one row per object, and Graph names
 * the object only when asked: without these the rows cannot be told apart.
 */
function withLevelIds(fields: string[], level?: string): string {
  const ids =
    level === "campaign" || level === "adset" || level === "ad"
      ? [`${level}_id`, `${level}_name`]
      : [];
  return [...ids, ...fields].join(",");
}

const TIMEZONE_RETRY_MS = 5 * 60 * 1000;
/** A finished report waits no longer than this for the zone its days are in. */
const TIMEZONE_WAIT_MS = 5_000;

/**
 * Meta Insights Service — Queries the Insights API for performance data.
 *
 * Supports date presets, custom date ranges, time increments,
 * breakdowns, and action attribution windows.
 */
export class MetaInsightsService {
  /** By account; a failed read is kept for a while, so that it is not repeated for every report. */
  private readonly timezones = new Map<string, { at: number; zone: Promise<string | undefined> }>();

  constructor(
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: MetaGraphApiClient,
    private readonly logger: Logger
  ) {}

  /**
   * The IANA time zone an account's reporting days are drawn in, read once per session
   * (`GET /act_{id}?fields=timezone_name`), or undefined where it cannot be read: a report is
   * never lost for it.
   */
  async getAccountTimezone(
    accountId: string,
    context?: RequestContext
  ): Promise<string | undefined> {
    const actId = normalizeMetaAdAccountId(accountId);
    const held = this.timezones.get(actId);
    if (held && ((await held.zone) || Date.now() - held.at < TIMEZONE_RETRY_MS)) return held.zone;
    const read = (async () => {
      try {
        await consumeMetaUserQuota(this.rateLimiter, this.httpClient);
        const account = (await this.httpClient.get(
          `/${actId}`,
          { fields: "timezone_name" },
          context
        )) as { timezone_name?: unknown } | undefined;
        return typeof account?.timezone_name === "string" ? account.timezone_name : undefined;
      } catch {
        return undefined;
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TIMEZONE_WAIT_MS);
    });
    const zone = Promise.race([read, late]).finally(() => clearTimeout(timer));
    this.timezones.set(actId, { at: Date.now(), zone });
    return zone;
  }

  private validateDateRangeInputs(
    entityId: string,
    options: { datePreset?: string; timeRange?: { since: string; until: string } },
    operation: "insights" | "async insights report" | "insights breakdowns"
  ): void {
    if (options.datePreset && options.timeRange) {
      this.logger.debug(
        { entityId, datePreset: options.datePreset, operation },
        `Rejecting ${operation} request: datePreset and timeRange are mutually exclusive`
      );
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "Cannot specify both datePreset and timeRange — they are mutually exclusive. Use one or the other."
      );
    }
  }

  /**
   * Get insights for an entity (account, campaign, ad set, or ad).
   */
  async getInsights(
    entityId: string,
    options: {
      fields?: string[];
      /** Requested on top of `fields`, or of the defaults. */
      extraFields?: string[];
      datePreset?: string;
      timeRange?: { since: string; until: string };
      timeIncrement?: string;
      level?: string;
      limit?: number;
      after?: string;
    },
    context?: RequestContext
  ): Promise<{ data: unknown[]; nextCursor?: string; summary?: unknown }> {
    this.validateDateRangeInputs(entityId, options, "insights");

    await consumeMetaUserQuota(this.rateLimiter, this.httpClient);

    const defaultFields = [
      "impressions",
      "clicks",
      "spend",
      "cpc",
      "cpm",
      "ctr",
      "reach",
      "frequency",
      "actions",
      "action_values",
      "conversions",
      "cost_per_action_type",
    ];

    const params: Record<string, string> = {
      fields: withExtraFields(
        options.fields?.join(",") || withLevelIds(defaultFields, options.level),
        options.extraFields
      ),
    };

    if (options.datePreset) {
      params.date_preset = options.datePreset;
    }

    if (options.timeRange) {
      params.time_range = JSON.stringify(options.timeRange);
    }

    if (options.timeIncrement) {
      params.time_increment = options.timeIncrement;
    }

    if (options.level) {
      params.level = options.level;
    }

    if (options.limit) {
      params.limit = String(options.limit);
    }

    if (options.after) {
      params.after = options.after;
    }

    const result = (await this.httpClient.get(`/${entityId}/insights`, params, context)) as Record<
      string,
      unknown
    >;

    const data = (result.data as unknown[]) || [];

    return {
      data,
      nextCursor: nextPageCursor(result.paging),
      summary: result.summary,
    };
  }

  /**
   * Submit an async insights report job.
   * Returns a reportRunId that can be polled via checkReportStatus.
   */
  async submitInsightsReport(
    entityId: string,
    options: {
      fields?: string[];
      datePreset?: string;
      timeRange?: { since: string; until: string };
      timeIncrement?: string;
      level?: string;
      breakdowns?: string[];
    },
    context?: RequestContext
  ): Promise<{ reportRunId: string }> {
    this.validateDateRangeInputs(entityId, options, "async insights report");

    await consumeMetaUserQuota(this.rateLimiter, this.httpClient);

    const defaultFields = [
      "impressions",
      "clicks",
      "spend",
      "cpc",
      "cpm",
      "ctr",
      "reach",
      "frequency",
      "actions",
      "action_values",
      "conversions",
      "cost_per_action_type",
    ];

    const data: Record<string, unknown> = {
      fields: options.fields?.join(",") || withLevelIds(defaultFields, options.level),
      async: 1,
    };

    if (options.datePreset) {
      data.date_preset = options.datePreset;
    }

    if (options.timeRange) {
      data.time_range = JSON.stringify(options.timeRange);
    }

    if (options.timeIncrement) {
      data.time_increment = options.timeIncrement;
    }

    if (options.level) {
      data.level = options.level;
    }

    if (options.breakdowns?.length) {
      data.breakdowns = options.breakdowns.join(",");
    }

    const result = (await this.httpClient.post(`/${entityId}/insights`, data, context)) as Record<
      string,
      unknown
    >;

    // Meta's async insights POST returns `{ report_run_id }` (an AdReportRun
    // handle), not `{ id }`. Never coerce a missing handle to a string: polling
    // "undefined" fails far from the cause.
    const reportRunId = result.report_run_id;
    if (typeof reportRunId !== "string" || reportRunId.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `Meta did not return a report_run_id for the async insights request on ${entityId}; no report job can be polled.`
      );
    }

    return { reportRunId };
  }

  /**
   * Check the status of an async insights report job.
   */
  async checkReportStatus(
    reportRunId: string,
    context?: RequestContext
  ): Promise<{
    reportRunId: string;
    status: string;
    asyncPercentCompletion?: number;
    errorCode?: number;
    errorMessage?: string;
    errorSubcode?: number;
    errorUserTitle?: string;
    errorUserMsg?: string;
  }> {
    await consumeMetaUserQuota(this.rateLimiter, this.httpClient);

    const result = (await this.httpClient.get(
      `/${reportRunId}`,
      {
        fields:
          "id,async_status,async_percent_completion,error_code,error_message,error_subcode,error_user_title,error_user_msg",
      },
      context
    )) as Record<string, unknown>;

    return {
      reportRunId: String(result.id ?? reportRunId),
      status: String(result.async_status ?? "Unknown"),
      asyncPercentCompletion:
        result.async_percent_completion != null
          ? Number(result.async_percent_completion)
          : undefined,
      errorCode: result.error_code != null ? Number(result.error_code) : undefined,
      errorMessage: result.error_message != null ? String(result.error_message) : undefined,
      errorSubcode: result.error_subcode != null ? Number(result.error_subcode) : undefined,
      errorUserTitle: result.error_user_title != null ? String(result.error_user_title) : undefined,
      errorUserMsg: result.error_user_msg != null ? String(result.error_user_msg) : undefined,
    };
  }

  /**
   * Download results from a completed async insights report.
   */
  async getReportResults(
    reportRunId: string,
    options: { limit?: number; after?: string },
    context?: RequestContext
  ): Promise<{ data: unknown[]; fetchedAllRows: boolean; nextCursor?: string }> {
    const data: unknown[] = [];
    let after = options.after;
    let fetchedAllRows = true;

    do {
      const remainingRows = options.limit ? options.limit - data.length : undefined;
      if (remainingRows !== undefined && remainingRows <= 0) {
        fetchedAllRows = false;
        break;
      }

      const params: Record<string, string> = {};
      if (remainingRows !== undefined) {
        params.limit = String(remainingRows);
      }
      if (after) {
        params.after = after;
      }

      // One read per page: each page is its own Graph call (#236 — this used
      // to draw a single token for however many pages the loop fetched).
      await consumeMetaUserQuota(this.rateLimiter, this.httpClient);
      const result = (await this.httpClient.get(
        `/${reportRunId}/insights`,
        params,
        context
      )) as Record<string, unknown>;

      const pageData = Array.isArray(result.data) ? result.data : [];
      data.push(...pageData);

      after = nextPageCursor(result.paging);

      if (!after) {
        break;
      }
      if (remainingRows !== undefined && data.length >= options.limit!) {
        fetchedAllRows = false;
        break;
      }
    } while (after);

    return {
      data,
      fetchedAllRows,
      nextCursor: after,
    };
  }

  /**
   * Get insights with breakdowns for an entity.
   */
  async getInsightsBreakdowns(
    entityId: string,
    options: {
      breakdowns: string[];
      fields?: string[];
      /** Requested on top of `fields`, or of the defaults. */
      extraFields?: string[];
      datePreset?: string;
      timeRange?: { since: string; until: string };
      timeIncrement?: string;
      level?: string;
      limit?: number;
      after?: string;
      actionAttributionWindows?: string[];
    },
    context?: RequestContext
  ): Promise<{ data: unknown[]; nextCursor?: string }> {
    this.validateDateRangeInputs(entityId, options, "insights breakdowns");

    await consumeMetaUserQuota(this.rateLimiter, this.httpClient);

    const defaultFields = [
      "impressions",
      "clicks",
      "spend",
      "cpc",
      "cpm",
      "ctr",
      "reach",
      "frequency",
      "actions",
    ];

    const params: Record<string, string> = {
      fields: withExtraFields(
        options.fields?.join(",") || withLevelIds(defaultFields, options.level),
        options.extraFields
      ),
      breakdowns: options.breakdowns.join(","),
    };

    if (options.datePreset) {
      params.date_preset = options.datePreset;
    }

    if (options.timeRange) {
      params.time_range = JSON.stringify(options.timeRange);
    }

    if (options.timeIncrement) {
      params.time_increment = options.timeIncrement;
    }

    if (options.level) {
      params.level = options.level;
    }

    if (options.limit) {
      params.limit = String(options.limit);
    }

    if (options.after) {
      params.after = options.after;
    }

    if (options.actionAttributionWindows?.length) {
      params.action_attribution_windows = options.actionAttributionWindows.join(",");
    }

    const result = (await this.httpClient.get(`/${entityId}/insights`, params, context)) as Record<
      string,
      unknown
    >;

    const data = (result.data as unknown[]) || [];

    return {
      data,
      nextCursor: nextPageCursor(result.paging),
    };
  }
}
