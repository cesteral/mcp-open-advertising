// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  createReportView,
  getReportViewFetchLimit,
  type MetricContext,
  type ReportViewInput,
  type ReportViewOutput,
  type ReportViewRow,
} from "@cesteral/shared";

/**
 * Rows the synchronous insights tools read from Meta before they stop and
 * hand back a cursor. Meta's `/insights` edge returns no total count, so the
 * only way to report a true `totalRows` is to follow `paging.next` to the end.
 * A breakdown report is usually far below this (age x gender is 18 rows); a
 * larger one is counted up to here and its `totalRows` is marked a lower bound.
 */
export const META_INSIGHTS_COUNT_MAX_ROWS = 5_000;

/**
 * Upper bound on Graph calls for one tool call, whatever page size Meta picks.
 * Each page draws its own quota token in the service.
 */
export const META_INSIGHTS_MAX_PAGES = 50;

/** Rows to read for a bounded view: enough to count the whole report, and never fewer than the view itself needs. */
export function getMetaInsightsFetchLimit(input?: ReportViewInput): number {
  return Math.max(getReportViewFetchLimit(input), META_INSIGHTS_COUNT_MAX_ROWS);
}

export interface InsightsPage {
  data: unknown[];
  nextCursor?: string;
}

/**
 * Follow Meta's cursor from `after` until the report is exhausted, `limit`
 * rows are in hand, or the page budget runs out. `nextCursor` is set only
 * when Meta has rows beyond the ones returned.
 */
export async function fetchInsightPages<TPage extends InsightsPage>(
  fetchPage: (page: { limit: number; after?: string }) => Promise<TPage>,
  options: { limit: number; after?: string }
): Promise<{ data: unknown[]; nextCursor?: string; firstPage: TPage }> {
  const firstPage = await fetchPage({ limit: options.limit, after: options.after });
  const data: unknown[] = [...firstPage.data];
  let after = firstPage.nextCursor;
  let pages = 1;

  while (after && data.length < options.limit && pages < META_INSIGHTS_MAX_PAGES) {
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
}): ReportViewOutput {
  const { rows, nextCursor } = params;
  const warnings = nextCursor
    ? [
        `Meta has more rows than the ${rows.length} read in this call, so totalRows is a lower bound` +
          (params.input.aggregateBy?.length ? " and aggregated totals are partial." : ".") +
          " Narrow the date range or breakdowns to get an exact count.",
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
