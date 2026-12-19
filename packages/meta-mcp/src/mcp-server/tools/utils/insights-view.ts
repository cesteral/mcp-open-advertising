// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  createReportView,
  formatReportViewResponse,
  getReportViewFetchLimit,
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
}): ReportViewOutput {
  const { rows, nextCursor } = params;
  const warnings = nextCursor
    ? [
        `Meta has more rows than the ${rows.length} read in this call, so totalRows is a lower bound` +
          (params.input.aggregateBy?.length ? " and aggregated totals are partial." : ".") +
          (params.exactCountHint ? ` ${params.exactCountHint}` : ""),
      ]
    : [];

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
