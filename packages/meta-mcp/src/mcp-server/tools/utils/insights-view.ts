// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  UNKNOWN_CURRENCY,
  buildMetricContext,
  createReportView,
  formatReportViewResponse,
  getReportViewFetchLimit,
  snapshotCurrency,
  type SettlingRule,
  type MetricContext,
  type ReportViewInput,
  type ReportViewOutput,
  type ReportViewRow,
} from "@cesteral/shared";

/**
 * Rows read from Meta when the caller opts in to an exact count. Meta's
 * `/insights` edge returns no total count, so the only way to report a true
 * `totalRows` is to follow `paging.next` to the end. That costs a Graph call
 * per page the caller never asked to see, so it happens only on request
 * (`countAllRows`); by default the tools read what the view needs and say
 * when `totalRows` is a lower bound. A breakdown report is usually far below
 * this (age x gender is 18 rows); a larger one is counted up to here.
 */
export const META_INSIGHTS_COUNT_MAX_ROWS = 5_000;

/**
 * Upper bound on Graph calls for one tool call, whatever page size Meta picks.
 * Each page draws its own quota token in the service.
 */
export const META_INSIGHTS_MAX_PAGES = 50;

/**
 * Rows to read for a bounded view. By default only what the view shows
 * (`offset + maxRows`, or the aggregation window); with `countAllRows`, enough
 * to count the whole report.
 */
export function getMetaInsightsFetchLimit(
  input?: ReportViewInput & { countAllRows?: boolean }
): number {
  const viewLimit = getReportViewFetchLimit(input);
  return input?.countAllRows ? Math.max(viewLimit, META_INSIGHTS_COUNT_MAX_ROWS) : viewLimit;
}

export interface InsightsPage {
  data: unknown[];
  nextCursor?: string;
}

/**
 * Follow Meta's cursor from `after` until the report is exhausted, `limit`
 * rows are in hand, or the page budget runs out. `nextCursor` is set only
 * when Meta has rows beyond the ones returned. Only `countAllRows` callers
 * walk; everyone else reads a single page.
 */
export async function fetchInsightPages<TPage extends InsightsPage>(
  fetchPage: (page: { limit: number; after?: string }) => Promise<TPage>,
  options: { limit: number; after?: string; maxPages?: number }
): Promise<{ data: unknown[]; nextCursor?: string; firstPage: TPage }> {
  const firstPage = await fetchPage({ limit: options.limit, after: options.after });
  const data: unknown[] = [...firstPage.data];
  let after = firstPage.nextCursor;
  let pages = 1;
  const maxPages = Math.min(options.maxPages ?? META_INSIGHTS_MAX_PAGES, META_INSIGHTS_MAX_PAGES);

  while (after && data.length < options.limit && pages < maxPages) {
    const page = await fetchPage({ limit: options.limit - data.length, after });
    pages++;
    data.push(...page.data);
    after = page.nextCursor;
  }

  return { data, nextCursor: after, firstPage };
}

/** The one string every row carries under `key`, or `undefined` if any differs or lacks it. */
function agreed(rows: ReportViewRow[], key: string): string | undefined {
  const first = rows[0]?.[key];
  if (typeof first !== "string") return undefined;
  return rows.every((row) => row[key] === first) ? first : undefined;
}

/** `7d_click`, `1d_view_7d_click`, ... Not `mixed`, which names no window. */
const ATTRIBUTION_WINDOW = /^\d+d_[a-z0-9_]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// basis: "Insights refresh every 15 minutes and do not change after 28 days of being reported"
// (developers.facebook.com/docs/marketing-api/insights/best-practices, read 2026-12-21).
const META_SETTLING: SettlingRule = {
  days: 28,
  note: "Meta can go on changing these figures, conversions above all, for 28 days.",
};

/** The window whose figures CPA and ROAS use, where the caller asked for just one. */
export const metaSingleWindow = (windows: string[] | undefined): string | undefined => {
  const named =
    windows?.flatMap((window) => window.split(",")).map((window) => window.trim()) ?? [];
  // `default` is no window of its own: it is what Meta's `value` counts.
  return named.length === 1 && ATTRIBUTION_WINDOW.test(named[0]!) ? named[0] : undefined;
};

/** The last day the rows cover, where they are all there is. */
function lastDayOf(rows: ReportViewRow[], nextCursor?: string): string | undefined {
  if (nextCursor) return undefined;
  const days = rows.map((row) => row.date_stop);
  return days.every((day) => typeof day === "string" && DAY.test(day))
    ? (days as string[]).sort().at(-1)
    : undefined;
}

/**
 * What the rows themselves say about the basis of their numbers. What the
 * caller named (`timeRange`, attribution windows) wins. A preset's window is
 * read off the rows only when it cannot be a slice of it: no `timeIncrement`
 * and no further pages.
 */
export function buildMetaInsightsMetricContext(params: {
  rows: ReportViewRow[];
  nextCursor?: string;
  datePreset?: string;
  timeRange?: { since: string; until: string };
  timeIncrement?: string;
  actionAttributionWindows?: string[];
  timezone?: string;
  conversionActionType?: string;
}): MetricContext {
  const { rows, timeRange } = params;
  const currency = snapshotCurrency(agreed(rows, "account_currency"));
  const fromRows = !!params.datePreset && !params.timeIncrement && !params.nextCursor;
  const start = fromRows ? agreed(rows, "date_start") : undefined;
  const end = fromRows ? agreed(rows, "date_stop") : undefined;
  const setting = agreed(rows, "attribution_setting");

  return buildMetricContext({
    source: "meta_ads",
    currency: currency === UNKNOWN_CURRENCY ? undefined : currency,
    dateRange: timeRange
      ? { start: timeRange.since, end: timeRange.until }
      : {
          start: start && DAY.test(start) ? start : undefined,
          end: end && DAY.test(end) ? end : undefined,
        },
    timezone: params.timezone,
    lastDay: lastDayOf(rows, params.nextCursor),
    settling: META_SETTLING,
    conversionEvent: params.conversionActionType,
    // CPA and ROAS are of the one window asked for, and otherwise of the rows' own setting.
    attributionWindow:
      metaSingleWindow(params.actionAttributionWindows) ??
      (setting && ATTRIBUTION_WINDOW.test(setting) ? setting : undefined),
  });
}

/** Whether `name` is among `fields`, which may hold comma-joined names. */
function namesField(fields: string[] | undefined, name: string): boolean {
  return !!fields?.some((field) =>
    field
      .split(",")
      .map((part) => part.trim())
      .includes(name)
  );
}

/** The row fields that say what the numbers mean. All are on every AdsInsights level. */
const BASIS_FIELDS = ["account_currency", "attribution_setting"];

/**
 * An amount without its currency, or a conversion without its attribution, cannot be read, so the
 * insights tools request those fields, and the account that the time zone is read from, whether or
 * not the caller did. `strip` takes out of the rows again what the caller did not name (in
 * `fields`, `columns` or `aggregateBy`), after `metricContext` has read it.
 */
export function metaBasisRequest(input: {
  entityId: string;
  fields?: string[];
  columns?: string[];
  aggregateBy?: string[];
  includeComputedMetrics?: boolean;
  conversionActionType?: string;
}): {
  extraFields: string[];
  strip: (rows: ReportViewRow[]) => ReportViewRow[];
} {
  // CPA and ROAS of a named conversion need these, whichever fields the caller listed.
  const figures =
    input.includeComputedMetrics && input.conversionActionType
      ? ["spend", "impressions", "actions", "action_values"]
      : [];
  const keys = [
    ...BASIS_FIELDS,
    ...(accountIdOf(input.entityId) ? [] : ["account_id"]),
    ...figures,
  ];
  const extraFields = keys.filter((key) => !namesField(input.fields, key));
  const unasked = new Set(
    extraFields.filter(
      (key) =>
        // Without `fields` Meta's figures are the tool's own defaults.
        (input.fields?.length || !figures.includes(key)) &&
        !namesField(input.columns, key) &&
        !namesField(input.aggregateBy, key)
    )
  );
  return {
    extraFields,
    strip: (rows) =>
      rows.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !unasked.has(key)))
      ),
  };
}

const accountIdOf = (entityId: string): string | undefined =>
  entityId.startsWith("act_") ? entityId : undefined;

/** The account the rows are of: the one asked about, or the one they all name. */
export function metaInsightsAccount(entityId: string, rows: ReportViewRow[]): string | undefined {
  return accountIdOf(entityId) ?? agreed(rows, "account_id");
}

export const META_MIXED_ATTRIBUTION_WARNING =
  "These rows count conversions under different attribution settings, so their conversions, CPA and ROAS are not like for like.";

/** The warning for rows whose conversions are attributed in different ways. */
export function metaMixedAttributionWarnings(
  rows: ReportViewRow[],
  actionAttributionWindows?: string[]
): string[] {
  // One window asked for is the same for every row.
  if (metaSingleWindow(actionAttributionWindows)) return [];
  const settings = new Set(rows.map((row) => row.attribution_setting).filter(Boolean));
  return settings.size > 1 || settings.has("mixed") ? [META_MIXED_ATTRIBUTION_WARNING] : [];
}

export const META_NO_ACTIONS_WARNING =
  "Meta reported no actions for this selection; that is not proof that conversion tracking is set up or working.";

/** Whether a read with these `fields` asks Meta for `actions`, which the default fields name. */
const metaRequestsActions = (fields: string[] | undefined): boolean =>
  !fields?.length || namesField(fields, "actions");

/**
 * The warning for a selection with impressions and no actions at all. Only when
 * `actions` was requested, and the whole selection was read: with a cursor before or after these rows, the
 * actions may be on another page. `fields` undefined means the default fields,
 * which name `actions`. Asking for `conversions` alone does not ask for them.
 */
export function metaMissingActionsWarnings(params: {
  rows: ReportViewRow[];
  fields?: string[];
  after?: string;
  nextCursor?: string;
}): string[] {
  const { rows, fields } = params;
  if (!metaRequestsActions(fields) || params.after || params.nextCursor) return [];
  const has = (value: unknown) => Array.isArray(value) && value.length > 0;
  if (rows.some((row) => has(row.actions) || has(row.conversions))) return [];
  return rows.some((row) => Number(row.impressions) > 0) ? [META_NO_ACTIONS_WARNING] : [];
}

/**
 * Bounded report view over the rows read from Meta, with one pagination
 * story: `offset` pages through the rows read in this call, and only once
 * those are exhausted does the response point at `after: nextCursor`.
 */
export function createMetaInsightsView(params: {
  rows: ReportViewRow[];
  nextCursor?: string;
  input: ReportViewInput;
  metricContext?: MetricContext;
  /** How the caller can get an exact count, appended to the lower-bound warning. */
  exactCountHint?: string;
  /** Warnings about the data itself, after the pagination ones. */
  dataWarnings?: string[];
}): ReportViewOutput {
  const { rows, nextCursor } = params;
  const warnings = nextCursor
    ? [
        `Meta has more rows than the ${rows.length} read in this call, so totalRows is a lower bound` +
          (params.input.aggregateBy?.length ? " and aggregated totals are partial." : ".") +
          (params.exactCountHint ? ` ${params.exactCountHint}` : ""),
      ]
    : [];

  warnings.push(...(params.dataWarnings ?? []));

  const view = createReportView({
    rows,
    totalRows: rows.length,
    input: params.input,
    warnings,
    metricContext: params.metricContext,
  });

  if (!nextCursor) return view;

  if (view.nextOffset === null) {
    view.warnings.push(
      "Rows read in this call are exhausted. Call again with after set to nextCursor to continue."
    );
  }
  return { ...view, truncated: true };
}

/** Text hint for the cursor, given only when offset paging has nothing left to show. */
export function formatInsightsCursorHint(result: {
  nextCursor?: string;
  nextOffset: number | null;
}): string {
  return result.nextCursor && result.nextOffset === null
    ? `\n\nMore results available. Use after: "${result.nextCursor}"`
    : "";
}

/**
 * `formatReportViewResponse` for a Meta insights view. `truncated` is also
 * true when only the cursor has more, and the shared text would then print
 * "Next offset: null"; the offset note belongs only to offset paging.
 */
export function formatMetaInsightsView(result: ReportViewOutput, label: string): string {
  return formatReportViewResponse({ ...result, truncated: result.nextOffset !== null }, label);
}
