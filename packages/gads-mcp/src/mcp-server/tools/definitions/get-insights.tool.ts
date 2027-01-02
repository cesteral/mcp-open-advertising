// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  computeGoogleRowMetrics,
  createReportView,
  formatReportViewResponse,
  getReportViewFetchLimit,
  ReportViewInputSchema,
  ReportViewOutputSchema,
} from "@cesteral/shared";
import { buildMetricContext } from "@cesteral/shared";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "gads_get_insights";
const TOOL_TITLE = "Google Ads Performance Insights";
const TOOL_DESCRIPTION = `Get performance insights for Google Ads entities using preset parameters.

Convenience wrapper around GAQL that constructs queries from simple inputs. For ad-hoc queries, use \`gads_gaql_search\` directly.

**Supported entity types:** campaign, adGroup, ad, keyword

**Default metrics:** impressions, clicks, cost_micros, conversions, ctr, average_cpc

**Date ranges:** Preset (TODAY, YESTERDAY, LAST_7_DAYS, etc.) OR custom (startDate + endDate)

**Computed metrics:** Set includeComputedMetrics=true for derived CPA, ROAS, CPM`;

const ENTITY_TYPE_ENUM = ["campaign", "adGroup", "ad", "keyword"] as const;
const METRIC_NAME_PATTERN = /^(metrics\.)?[a-z_][a-z0-9_]*$/;

const DATE_RANGE_ENUM = [
  "TODAY",
  "YESTERDAY",
  "LAST_7_DAYS",
  "LAST_30_DAYS",
  "THIS_MONTH",
  "LAST_MONTH",
  "LAST_90_DAYS",
] as const;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_METRICS = [
  "metrics.impressions",
  "metrics.clicks",
  "metrics.cost_micros",
  "metrics.conversions",
  "metrics.ctr",
  "metrics.average_cpc",
];

// The levels above each entity, selected so a row says where it belongs. Each is
// an "Attributed resource" of the FROM resource in the v26 field reference.
const PARENT_FIELDS_MAP: Record<string, string[]> = {
  campaign: [],
  adGroup: ["campaign.id", "campaign.name"],
  ad: ["ad_group.id", "ad_group.name", "campaign.id", "campaign.name"],
  keyword: ["ad_group.id", "ad_group.name", "campaign.id", "campaign.name"],
};

// The row keys PARENT_FIELDS_MAP adds, as the REST answer names them.
const PARENT_ROW_KEYS_MAP: Record<string, string[]> = {
  campaign: [],
  adGroup: ["campaign"],
  ad: ["adGroup", "campaign"],
  keyword: ["adGroup", "campaign"],
};

// Account facts for `metricContext` and the conversion warning. Read in the same
// query (`customer` is attributed to all four resources) and removed from rows.
const CUSTOMER_FIELDS = [
  "customer.currency_code",
  "customer.time_zone",
  "customer.conversion_tracking_setting.conversion_tracking_status",
];

const NO_CONVERSION_TRACKING_WARNING =
  "This account does not use conversion tracking, so 0 conversions (and any CPA or ROAS) is not a measured zero.";

const CONVERSION_EVENT =
  "All conversion actions in this account's Conversions column, added up by Google. To name or separate them, query segments.conversion_action_name with metrics.conversions in gads_gaql_search.";

// basis: https://support.google.com/google-ads/answer/6239119 ("conversions can be reported up
// to 90 days after the click"). An action's own window can be shorter; it is not read here.
const SETTLING = {
  days: 90,
  note: "Google can report a conversion up to 90 days after the click, depending on each conversion action's window, so conversions can still be added.",
};

const GAQL_RESOURCE_MAP: Record<string, string> = {
  campaign: "campaign",
  adGroup: "ad_group",
  ad: "ad_group_ad",
  keyword: "keyword_view",
};

const ENTITY_ID_FIELD_MAP: Record<string, string> = {
  campaign: "campaign.id",
  adGroup: "ad_group.id",
  ad: "ad_group_ad.ad.id",
  keyword: "ad_group_criterion.criterion_id",
};

const ENTITY_NAME_FIELD_MAP: Record<string, string> = {
  campaign: "campaign.name",
  adGroup: "ad_group.name",
  ad: "ad_group_ad.ad.name",
  keyword: "ad_group_criterion.keyword.text",
};

export const GetInsightsInputSchema = z
  .object({
    customerId: CustomerIdSchema,
    entityType: z.enum(ENTITY_TYPE_ENUM).describe("Type of entity to get insights for"),
    entityId: z
      .string()
      .regex(/^\d+$/, "entityId must be numeric")
      .optional()
      .describe("Filter to a specific entity ID"),
    dateRange: z
      .enum(DATE_RANGE_ENUM)
      .optional()
      .describe("Preset date range for metrics (use this OR startDate+endDate)"),
    startDate: z
      .string()
      .regex(DATE_PATTERN, "startDate must be YYYY-MM-DD")
      .optional()
      .describe("Custom start date (YYYY-MM-DD) — requires endDate"),
    endDate: z
      .string()
      .regex(DATE_PATTERN, "endDate must be YYYY-MM-DD")
      .optional()
      .describe("Custom end date (YYYY-MM-DD) — requires startDate"),
    metrics: z
      .array(
        z
          .string()
          .regex(
            METRIC_NAME_PATTERN,
            "metrics must be metric names like 'clicks' or 'metrics.clicks'"
          )
      )
      .optional()
      .describe(
        "Metrics to include (defaults to impressions, clicks, cost_micros, conversions, ctr, average_cpc)"
      ),
    includeComputedMetrics: z
      .boolean()
      .optional()
      .default(false)
      .describe("Include computed CPA, ROAS, CPM derived from raw metrics"),
  })
  .merge(ReportViewInputSchema)
  .refine(
    (data) => {
      const hasPreset = !!data.dateRange;
      const hasCustomStart = !!data.startDate;
      const hasCustomEnd = !!data.endDate;
      // Must have preset OR both custom dates (not both, not neither)
      if (hasPreset && (hasCustomStart || hasCustomEnd)) return false;
      if (!hasPreset && !hasCustomStart && !hasCustomEnd) return false;
      if (hasCustomStart !== hasCustomEnd) return false;
      return true;
    },
    {
      message: "Provide either dateRange OR both startDate and endDate (not both, not neither)",
    }
  )
  .refine(
    (data) => {
      if (data.startDate && data.endDate) {
        return data.startDate <= data.endDate;
      }
      return true;
    },
    {
      message: "startDate must be on or before endDate",
    }
  )
  .describe("Parameters for getting Google Ads performance insights");

export const GetInsightsOutputSchema = z
  .object({
    ...ReportViewOutputSchema.shape,
    totalResults: z.number().describe("Number of results returned"),
    dateRange: z.string().describe("Date range used"),
    startDate: z.string().optional().describe("Custom start date (when used)"),
    endDate: z.string().optional().describe("Custom end date (when used)"),
    timestamp: z.string().datetime(),
  })
  .describe("Google Ads performance insights");

type GetInsightsInput = z.infer<typeof GetInsightsInputSchema>;
type GetInsightsOutput = z.infer<typeof GetInsightsOutputSchema>;
type DatePreset = (typeof DATE_RANGE_ENUM)[number];
type DateWindow = { start: string; end: string };

/**
 * The dates a preset covers, with "today" taken in the account's time zone, as
 * Google evaluates them (LAST_N_DAYS excludes today). THIS_MONTH ends today: no
 * later day of the month has data. Throws `RangeError` for an unknown zone.
 *
 * basis: https://developers.google.com/google-ads/api/docs/query/date-ranges
 */
function resolvePresetWindow(preset: DatePreset, timeZone: string, now: Date): DateWindow {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const [year, month, day] = [part("year"), part("month"), part("day")];
  // UTC arithmetic on the calendar date, so no DST shift can move a day.
  const date = (m: number, d: number) =>
    new Date(Date.UTC(year, m - 1, d)).toISOString().slice(0, 10);
  const daysAgo = (n: number) => date(month, day - n);

  switch (preset) {
    case "TODAY":
      return { start: daysAgo(0), end: daysAgo(0) };
    case "YESTERDAY":
      return { start: daysAgo(1), end: daysAgo(1) };
    case "LAST_7_DAYS":
      return { start: daysAgo(7), end: daysAgo(1) };
    case "LAST_30_DAYS":
      return { start: daysAgo(30), end: daysAgo(1) };
    case "THIS_MONTH":
      return { start: date(month, 1), end: daysAgo(0) };
    case "LAST_MONTH":
      return { start: date(month - 1, 1), end: date(month, 0) };
    case "LAST_90_DAYS":
      return { start: daysAgo(90), end: daysAgo(1) };
  }
}

/**
 * GAQL has no LAST_90_DAYS literal, so that preset is sent as explicit dates,
 * which needs the account's time zone first. Never guesses one.
 */
async function resolveLast90Days(
  gadsService: ReturnType<typeof resolveSessionServices>["gadsService"],
  customerId: string,
  context: RequestContext
): Promise<DateWindow & { timeZone: string }> {
  try {
    const timeZone = await gadsService.getCustomerTimeZone(customerId, context);
    return { ...resolvePresetWindow("LAST_90_DAYS", timeZone, new Date()), timeZone };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new McpError(
      error instanceof McpError ? error.code : JsonRpcErrorCode.InternalError,
      `Cannot resolve LAST_90_DAYS without the account's time zone (${reason}). Pass startDate and endDate instead.`,
      error instanceof McpError ? error.data : undefined,
      { cause: error }
    );
  }
}

function metricFieldsFor(input: GetInsightsInput): string[] {
  if (!input.metrics || input.metrics.length === 0) return DEFAULT_METRICS;
  return input.metrics.map((m) => {
    if (!METRIC_NAME_PATTERN.test(m)) {
      throw new McpError(JsonRpcErrorCode.InvalidParams, `Invalid metric name: ${m}`);
    }
    return m.startsWith("metrics.") ? m : `metrics.${m}`;
  });
}

/** `window`, when given, replaces the preset with explicit dates. */
function buildGaqlQuery(input: GetInsightsInput, fetchLimit: number, window?: DateWindow): string {
  const resource = GAQL_RESOURCE_MAP[input.entityType];
  const idField = ENTITY_ID_FIELD_MAP[input.entityType];
  const nameField = ENTITY_NAME_FIELD_MAP[input.entityType];

  const selectFields = [
    idField,
    nameField,
    ...PARENT_FIELDS_MAP[input.entityType]!,
    ...metricFieldsFor(input),
    ...CUSTOMER_FIELDS,
  ].join(", ");

  const whereClauses: string[] = [];

  if (window) {
    whereClauses.push(`segments.date BETWEEN '${window.start}' AND '${window.end}'`);
  } else if (input.dateRange) {
    whereClauses.push(`segments.date DURING ${input.dateRange}`);
  } else if (input.startDate && input.endDate) {
    whereClauses.push(`segments.date BETWEEN '${input.startDate}' AND '${input.endDate}'`);
  }

  if (input.entityId) {
    if (!/^\d+$/.test(input.entityId)) {
      throw new McpError(JsonRpcErrorCode.InvalidParams, "entityId must be numeric");
    }
    whereClauses.push(`${idField} = ${input.entityId}`);
  }

  const whereClause = whereClauses.join(" AND ");

  return `SELECT ${selectFields} FROM ${resource} WHERE ${whereClause} ORDER BY metrics.impressions DESC LIMIT ${fetchLimit} PARAMETERS omit_unselected_resource_names=true`;
}

export async function getInsightsLogic(
  input: GetInsightsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetInsightsOutput> {
  const { gadsService } = resolveSessionServices(sdkContext);
  const fetchLimit = getReportViewFetchLimit(input);

  // Rejects a bad metric name before anything is read.
  const metricFields = metricFieldsFor(input);
  const last90 =
    input.dateRange === "LAST_90_DAYS"
      ? await resolveLast90Days(gadsService, input.customerId, context)
      : undefined;
  const requestedAt = new Date();

  const query = buildGaqlQuery(input, fetchLimit, last90);

  const result = await gadsService.gaqlSearch(
    input.customerId,
    query,
    fetchLimit,
    undefined,
    context
  );

  const rawRows = result.results as unknown as Record<string, any>[];
  // One account per query, so any row's `customer` speaks for all of them.
  const customer = rawRows.find((row) => row.customer)?.customer;
  let results: Record<string, any>[] = rawRows.map(({ customer: _customer, ...row }) => row);

  // Parents are context, not metrics: aggregation would turn each into a 0
  // column, so they take part only when the caller groups by them.
  const aggregateBy = input.aggregateBy;
  if (aggregateBy?.length) {
    const ungrouped = PARENT_ROW_KEYS_MAP[input.entityType]!.filter(
      (key) => !aggregateBy.includes(key)
    );
    for (const row of results) {
      for (const key of ungrouped) delete row[key];
    }
  }

  const readsConversions = metricFields.some((field) => field.includes("conversion"));
  const readsColumn = metricFields.some((field) => /\bconversions(_value)?$/.test(field));
  const untracked =
    customer?.conversionTrackingSetting?.conversionTrackingStatus === "NOT_CONVERSION_TRACKED";

  if (input.includeComputedMetrics) {
    results = results.map((row) => ({
      ...row,
      computedMetrics: computeGoogleRowMetrics(row.metrics ?? {}, {
        conversionsMeasured: !untracked,
      }),
    }));
  }

  const timeZone: string | undefined = customer?.timeZone ?? last90?.timeZone;

  let window: { start?: string; end?: string } = {
    start: input.startDate,
    end: input.endDate,
  };
  if (last90) {
    window = last90;
  } else if (input.dateRange && timeZone) {
    try {
      window = resolvePresetWindow(input.dateRange, timeZone, requestedAt);
    } catch {
      // A zone this runtime does not know: the window stays unknown.
    }
  }

  const warnings: string[] = [];
  if (untracked && readsConversions) {
    warnings.push(NO_CONVERSION_TRACKING_WARNING);
  }
  if (result.nextPageToken) {
    warnings.push(
      "More rows are available. Use gads_gaql_search with the returned page token to continue."
    );
  }

  const dateRangeLabel = input.dateRange || `${input.startDate} to ${input.endDate}`;

  return {
    ...createReportView({
      rows: results,
      totalRows: results.length + (result.nextPageToken ? 1 : 0),
      input,
      metricContext: buildMetricContext({
        source: "google_ads",
        currency: customer?.currencyCode,
        timezone: timeZone,
        dateRange: window,
        ...(readsConversions && !untracked
          ? { conversionEvent: readsColumn ? CONVERSION_EVENT : undefined, settling: SETTLING }
          : {}),
        now: requestedAt,
      }),
      warnings,
    }),
    totalResults: results.length,
    dateRange: dateRangeLabel,
    ...(input.startDate && { startDate: input.startDate }),
    ...(input.endDate && { endDate: input.endDate }),
    timestamp: new Date().toISOString(),
  };
}

export function getInsightsResponseFormatter(result: GetInsightsOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Insights (${result.dateRange}): ${result.returnedRows} result(s)\n\n${formatReportViewResponse(result, "Insight data")}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getInsightsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetInsightsInputSchema,
  outputSchema: GetInsightsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Campaign performance last 30 days",
      input: {
        customerId: "1234567890",
        entityType: "campaign",
        dateRange: "LAST_30_DAYS",
      },
    },
    {
      label: "Ad group metrics for specific campaign",
      input: {
        customerId: "1234567890",
        entityType: "adGroup",
        dateRange: "LAST_7_DAYS",
        mode: "rows",
        maxRows: 100,
      },
    },
    {
      label: "Custom date range with computed metrics",
      input: {
        customerId: "1234567890",
        entityType: "campaign",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        includeComputedMetrics: true,
      },
    },
  ],
  logic: getInsightsLogic,
  responseFormatter: getInsightsResponseFormatter,
  // Rows carry campaign/ad group/ad names and keyword text selected by the query.
  untrustedContent: {
    structuredPaths: ["$.headers", "$.selectedColumns", "$.rows", "$.previewRows", "$.warnings"],
    contentBlocks: [0],
  },
};
