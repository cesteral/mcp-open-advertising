// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Computed Metrics Utility
 *
 * Derives CPA, ROAS, and CPM from raw Google Ads metrics.
 *
 * Note: gads-mcp intentionally does not adopt @cesteral/shared's
 * `appendComputedMetricsToRows` because the GAQL response shape nests
 * metrics under `row.metrics.*` (e.g. `metrics.cost_micros`) rather than
 * living at the top-level of a flat row record. The shared helper expects
 * flat `Record<string, string>` rows. Per the Phase 2 migration plan,
 * gads-mcp only needs the bounded-view contract (already in place) and
 * the ComputedMetricsFlagSchema input gate (already in place as an
 * inline z.boolean()). No polling loop, CSV parser, or status normalizer
 * applies because Google Ads GAQL is synchronous and returns JSON.
 */

export interface ComputedMetrics {
  cpa: number | null;
  roas: number | null;
  cpm: number | null;
}

/**
 * A metric by its GAQL name. The REST answer uses the camelCase JSON name
 * (`costMicros`, `conversionsValue`), as a live `googleAds:search` row did on
 * 2026-12-11; the snake_case name is read too, for rows shaped that way.
 */
function metric(metrics: Record<string, unknown>, snake: string): unknown {
  const camel = snake.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  return metrics[camel] ?? metrics[snake];
}

export function computeMetrics(metrics: Record<string, unknown>): ComputedMetrics {
  const cost = Number(metric(metrics, "cost_micros") || 0) / 1_000_000;
  const conversions = Number(metric(metrics, "conversions") || 0);
  const rawConversionsValue = metric(metrics, "conversions_value");
  const impressions = Number(metric(metrics, "impressions") || 0);

  return {
    cpa: conversions > 0 ? cost / conversions : null,
    // conversions_value is not among the default metrics: unselected, ROAS is
    // unknown (null), not 0.
    roas: cost > 0 && rawConversionsValue !== undefined ? Number(rawConversionsValue) / cost : null,
    cpm: impressions > 0 ? (cost / impressions) * 1000 : null,
  };
}

export function addComputedMetrics(row: Record<string, any>): Record<string, any> {
  const metrics = row.metrics || {};
  return {
    ...row,
    computedMetrics: computeMetrics(metrics),
  };
}
