// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { computeMetrics, reportNumber } from "@cesteral/shared";
import type { ComputedMetrics } from "@cesteral/shared";

/**
 * Computed metrics for Meta Insights rows.
 *
 * Meta returns `actions` and `action_values` as `list<AdsActionStats>`: one
 * `{ action_type, value }` per kind of action, clicks and views among them, in no
 * promised order, and the same purchase under several names (`purchase`,
 * `omni_purchase`, `offsite_conversion.fb_pixel_purchase`). So no entry may be taken
 * by its place, and no two types may be added up: CPA and ROAS are of the one
 * action type the caller names, and are empty until one is named.
 */
export const MetaComputedMetricsInputSchema = z.object({
  conversionActionType: z
    .string()
    .regex(/^[A-Za-z0-9_.]+$/, "conversionActionType is one action_type, such as omni_purchase")
    .optional()
    .describe(
      "The one action_type that CPA and ROAS count, e.g. omni_purchase or lead, as listed in `actions`. Without it they are empty: Meta reports one sale under several types, which must not be added up"
    ),
});

export interface MetaRowMetrics extends ComputedMetrics {
  conversionActionType: string | null;
  /** How many of them; null where the row does not say. */
  conversions: number | null;
  conversionValue: number | null;
}

interface MetaRowOptions {
  attributionWindow?: string;
  actionsRequested?: boolean;
}

/**
 * One action type's figure, or null where the list does not have it. Meta's `value` is counted
 * under the default attribution; a window that was asked for has a key of its own ("1d_click").
 * basis: https://developers.facebook.com/docs/marketing-api/reference/ads-action-stats/
 */
function actionFigure(list: unknown, actionType: string, window = "value"): number | null {
  if (!Array.isArray(list)) return null;
  const values = list
    .filter((stat) => stat?.action_type === actionType)
    .map((stat) => reportNumber(stat[window]));
  // Several entries of one type are its parts, as with an action breakdown.
  return values.length === 0 || values.includes(null)
    ? null
    : values.reduce<number>((total, value) => total + value!, 0);
}

/**
 * `attributionWindow` is the one window asked for, where there is one. `actionsRequested` tells an
 * action that did not happen from one nobody asked for: Meta leaves out what did not happen, down
 * to the whole `actions` list.
 */
export function computeMetaRowMetrics(
  row: Record<string, unknown>,
  conversionActionType?: string,
  { attributionWindow, actionsRequested = true }: MetaRowOptions = {}
): MetaRowMetrics {
  const impressions = reportNumber(row.impressions);
  let conversions: number | null = null;
  let conversionValue: number | null = null;
  if (conversionActionType) {
    conversions = actionFigure(row.actions, conversionActionType, attributionWindow);
    conversionValue = actionFigure(row.action_values, conversionActionType, attributionWindow);
    const named =
      Array.isArray(row.actions) &&
      row.actions.some((stat) => stat?.action_type === conversionActionType);
    const listed =
      Array.isArray(row.actions) ||
      (row.actions === undefined && actionsRequested && impressions !== null);
    // A value without its count is a figure this cannot explain, so it is no zero.
    if (listed && !named && conversionValue === null) conversions = 0;
  }
  return {
    ...computeMetrics({
      cost: reportNumber(row.spend),
      impressions,
      clicks: reportNumber(row.clicks),
      conversions,
      conversionValue,
    }),
    conversionActionType: conversionActionType ?? null,
    conversions,
    conversionValue,
  };
}

const MAX_LISTED_TYPES = 30;

/** What to say beside computed metrics whose CPA and ROAS cannot be given, or count nothing. */
export function metaConversionWarnings(
  rows: Record<string, unknown>[],
  conversionActionType?: string,
  attributionWindow?: string
): string[] {
  if (rows.length === 0) return [];
  const types = [
    ...new Set(
      rows.flatMap((row) =>
        Array.isArray(row.actions)
          ? row.actions.map((stat) => stat?.action_type).filter((type) => typeof type === "string")
          : []
      )
    ),
  ].sort();
  if (conversionActionType && types.includes(conversionActionType)) {
    const unwindowed =
      attributionWindow &&
      rows.some(
        ({ actions }) =>
          Array.isArray(actions) &&
          actions.some((stat) => stat?.action_type === conversionActionType) &&
          actionFigure(actions, conversionActionType, attributionWindow) === null
      );
    return unwindowed
      ? [
          `Meta gave no ${attributionWindow} figure for ${conversionActionType} in some rows, so their CPA is empty: not known, not zero.`,
        ]
      : [];
  }
  const more = types.length - MAX_LISTED_TYPES;
  const listed =
    types.length > 0
      ? `Action types in these rows: ${types.slice(0, MAX_LISTED_TYPES).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`
      : "These rows list no actions.";
  return [
    conversionActionType
      ? `No row reports the action type ${conversionActionType}: check its name before reading that as no conversions. ${listed}`
      : `CPA and ROAS are empty because no conversion was named. Set conversionActionType to one action type; do not add types up, since they overlap. ${listed}`,
  ];
}

/**
 * Append the fleet's flat computed-metric columns (`cpa`, `roas`, `cpm`, `ctr`,
 * `cpc`, as strings) and what they count to async-report rows WITHOUT altering the
 * row's own values — array fields such as `actions` are passed through untouched.
 */
export function appendMetaComputedMetricsToRows(
  rows: Record<string, unknown>[],
  conversionActionType?: string
): Record<string, unknown>[] {
  // The report was requested elsewhere: only a row with the list shows that it was asked for.
  const actionsRequested = rows.some((row) => Array.isArray(row.actions));
  return rows.map((row) => {
    const metrics = computeMetaRowMetrics(row, conversionActionType, { actionsRequested });
    return {
      ...row,
      ...Object.fromEntries(
        Object.entries(metrics)
          // The row can have a `conversions` list of Meta's own.
          .map(([key, value]) => [key === "conversions" ? "conversionCount" : key, value])
          .map(([key, value]) => [key, value?.toString() ?? ""])
      ),
    };
  });
}
