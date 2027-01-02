// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  appendComputedMetricColumns,
  buildMetricContext,
  type ColumnAliases,
  type MetricContext,
} from "@cesteral/shared";

/**
 * Snapchat money amounts are micro-currency: 1,000,000 micros = 1.00 of the
 * ad account's currency. The package applies this to every monetary field it
 * handles — `bid_micro` (adjustBids divides/multiplies by it), the budget
 * fields, and the canonical snapshots (capture-snapshot.ts). Report `spend`
 * and `conversion_purchases_value` follow the same convention.
 */
export const SNAPCHAT_MICROS_PER_CURRENCY_UNIT = 1_000_000;

/** "swipes" is Snapchat's term for clicks; "spend" is cost. */
export const SNAPCHAT_COMPUTED_METRIC_ALIASES: ColumnAliases = {
  cost: ["spend", "cost"],
  impressions: ["impressions"],
  clicks: ["swipes", "clicks"],
  conversions: ["conversion_purchases", "conversions"],
  conversionValue: ["conversion_purchases_value", "conversion_value"],
};

/** Append CPA, ROAS, CPM, CTR and CPC in account currency, blank where a column they need is absent. */
export function appendSnapchatComputedMetrics(
  headers: string[],
  rows: string[][]
): ReturnType<typeof appendComputedMetricColumns> {
  return appendComputedMetricColumns(headers, rows, SNAPCHAT_COMPUTED_METRIC_ALIASES, {
    moneyDivisor: SNAPCHAT_MICROS_PER_CURRENCY_UNIT,
  });
}

/**
 * The days of a window whose end is the first moment after it. Times that are not midnight as
 * written are not in the account's own zone, or are no whole days, so they give no days.
 */
export function snapchatMetricContext(
  startTime: string,
  endTime: string,
  conversionEvent?: string
): MetricContext {
  const wholeDays = [startTime, endTime].every((time) =>
    /T00:00(:00)?(\.0+)?(?![:.\d])/.test(time)
  );
  return buildMetricContext({
    source: "snapchat",
    dateRange: wholeDays
      ? {
          start: startTime.slice(0, 10),
          end: new Date(Date.parse(endTime.slice(0, 10)) - 1).toISOString().slice(0, 10),
        }
      : undefined,
    conversionEvent,
  });
}
