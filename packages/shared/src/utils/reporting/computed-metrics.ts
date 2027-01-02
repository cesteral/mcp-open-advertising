// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";

/**
 * Generic computed metrics utility.
 *
 * Derives CPA, ROAS, CPM, CTR, CPC from normalized delivery inputs.
 * Each MCP server is responsible for normalizing platform-specific field names
 * and unit conversions (e.g. cost_micros → cost) before calling this function.
 */

/** `null` is a figure the report does not give. It is never read as 0. */
export interface ComputedMetricsInput {
  /** Total spend in currency units (not micros) */
  cost: number | null;
  impressions: number | null;
  clicks: number | null;
  conversions: number | null;
  /** Total conversion value (revenue) in currency units */
  conversionValue: number | null;
}

export interface ComputedMetrics {
  /** Cost per acquisition: cost / conversions */
  cpa: number | null;
  /** Return on ad spend: conversionValue / cost */
  roas: number | null;
  /** Cost per mille: (cost / impressions) * 1000 */
  cpm: number | null;
  /** Click-through rate: (clicks / impressions) * 100 */
  ctr: number | null;
  /** Cost per click: cost / clicks */
  cpc: number | null;
}

export function computeMetrics(input: ComputedMetricsInput): ComputedMetrics {
  const { cost, impressions, clicks, conversions, conversionValue } = input;
  return {
    cpa: ratio(cost, conversions, round2),
    roas: ratio(conversionValue, cost, round4),
    cpm: ratio(cost, impressions, (n) => round2(n * 1000)),
    ctr: ratio(clicks, impressions, (n) => round4(n * 100)),
    cpc: ratio(cost, clicks, round2),
  };
}

/** Null where either figure is missing, or there is nothing to divide by. */
function ratio(
  top: number | null,
  bottom: number | null,
  round: (n: number) => number
): number | null {
  return top !== null && bottom !== null && bottom > 0 ? round(top / bottom) : null;
}

/** A report's figure as a number; `null` where it gives none (absent, blank or not a number). */
export function reportNumber(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Zod schema fragment for the `includeComputedMetrics` flag.
 *
 * Merge into a tool input schema via `.merge(ComputedMetricsFlagSchema)` so every
 * reporting download tool inherits the same opt-in flag (default: `false`).
 */
export const ComputedMetricsFlagSchema = z.object({
  includeComputedMetrics: z.boolean().default(false),
});

export type ComputedMetricRow = Record<string, string>;

const REQUIRED_INPUT_KEYS = [
  "cost",
  "impressions",
  "clicks",
  "conversions",
  "conversionValue",
] as const;

type RequiredInputKey = (typeof REQUIRED_INPUT_KEYS)[number];

/** A column name, with what to divide it by where it is not in currency units (micros: 1_000_000). */
type ColumnAlias = string | { column: string; divisor: number };

/** Optional per-key alias map for platforms that name columns differently. */
export type ColumnAliases = Partial<Record<RequiredInputKey, readonly ColumnAlias[]>>;

const MONEY_KEYS: ReadonlySet<RequiredInputKey> = new Set(["cost", "conversionValue"]);

const COMPUTED_KEYS = ["cpa", "roas", "cpm", "ctr", "cpc"] as const;

/** Finds the input columns once, and computes a row's metrics from them. */
function rowComputer(
  headers: readonly string[],
  aliases: ColumnAliases,
  moneyDivisor = 1
): {
  missing: RequiredInputKey[];
  header: (key: RequiredInputKey) => string | undefined;
  compute: (cell: (header: string) => unknown) => ComputedMetrics;
} {
  const byName = new Map(headers.map((header) => [header.toLowerCase(), header]));
  const columns = new Map<RequiredInputKey, { header: string; divisor: number }>();
  for (const key of REQUIRED_INPUT_KEYS) {
    for (const alias of [key, ...(aliases[key] ?? [])]) {
      const { column, divisor } =
        typeof alias === "string"
          ? { column: alias, divisor: MONEY_KEYS.has(key) ? moneyDivisor : 1 }
          : alias;
      const header = byName.get(column.toLowerCase());
      if (header === undefined) continue;
      columns.set(key, { header, divisor });
      break;
    }
  }
  return {
    missing: REQUIRED_INPUT_KEYS.filter((key) => !columns.has(key)),
    header: (key) => columns.get(key)?.header,
    compute: (cell) => {
      const figure = (key: RequiredInputKey): number | null => {
        const column = columns.get(key);
        const value = column ? reportNumber(cell(column.header)) : null;
        return column && value !== null ? value / column.divisor : null;
      };
      return computeMetrics({
        cost: figure("cost"),
        impressions: figure("impressions"),
        clicks: figure("clicks"),
        conversions: figure("conversions"),
        conversionValue: figure("conversionValue"),
      });
    },
  };
}

/**
 * Append CPA, ROAS, CPM, CTR, CPC columns to each row based on detected input columns.
 *
 * - Opt-in at the tool layer via {@link ComputedMetricsFlagSchema}.
 * - Input columns are detected on the first row by checking the canonical key
 *   first, then each alias supplied in `aliases`, whatever their case.
 * - A missing column or a blank cell leaves the metrics that need it blank, never 0.
 *   Missing columns are also listed in `_computedMetricsWarnings`.
 * - A no-op on an empty input array.
 * - `options.moneyDivisor` converts the money columns (`cost`,
 *   `conversionValue`) into currency units before computing, for platforms
 *   whose reports carry micro-currency (e.g. Snapchat: 1_000_000). An alias
 *   with a divisor of its own uses that instead. The row's own values are left
 *   as the platform sent them.
 */
export function appendComputedMetricsToRows(
  rows: ComputedMetricRow[],
  aliases: ColumnAliases = {},
  options: { moneyDivisor?: number } = {}
): ComputedMetricRow[] {
  if (rows.length === 0) return rows;
  const { missing, compute } = rowComputer(Object.keys(rows[0]!), aliases, options.moneyDivisor);
  const warnings = missing.map((key) => `missing:${key}`).join(",");
  return rows.map((row) => {
    const metrics = compute((header) => row[header]);
    const out: ComputedMetricRow = { ...row };
    for (const key of COMPUTED_KEYS) out[key] = metrics[key]?.toString() ?? "";
    if (warnings) out._computedMetricsWarnings = warnings;
    return out;
  });
}

/**
 * The same for a header row and its cells, as `computed_cpa`, `computed_roas` and so on.
 * `conversionEvent` names the columns that CPA and ROAS were computed from, for `metricContext`.
 */
export function appendComputedMetricColumns(
  headers: string[],
  rows: string[][],
  aliases: ColumnAliases,
  options: { moneyDivisor?: number } = {}
): { headers: string[]; rows: string[][]; conversionEvent?: string } {
  const { compute, header } = rowComputer(headers, aliases, options.moneyDivisor);
  const count = header("conversions");
  const value = header("conversionValue");
  const conversionEvent = [
    ...(count ? [`CPA counts the report's ${count} column`] : []),
    ...(value ? [`ROAS uses its ${value} column`] : []),
  ].join("; ");
  return {
    ...(conversionEvent ? { conversionEvent } : {}),
    headers: [...headers, ...COMPUTED_KEYS.map((key) => `computed_${key}`)],
    rows: rows.map((row) => {
      const metrics = compute((header) => row[headers.indexOf(header)]);
      return [...row, ...COMPUTED_KEYS.map((key) => metrics[key]?.toString() ?? "")];
    }),
  };
}

/**
 * CPA, ROAS and CPM of a row of a Google query (Google Ads, Search Ads 360), from its `metrics`
 * object. A REST answer uses the camelCase JSON names (`costMicros`), as a live
 * `googleAds:search` row did on 2026-12-11; the snake_case names are read too.
 *
 * A metric the query did not select is unknown. `conversionsMeasured: false` is an account that
 * tracks no conversions, whose 0 is not a measured zero.
 */
export function computeGoogleRowMetrics(
  metrics: Record<string, unknown>,
  options: { conversionsMeasured?: boolean } = {}
): Pick<ComputedMetrics, "cpa" | "roas" | "cpm"> {
  const metric = (snake: string): number | null => {
    const camel = snake.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    return reportNumber(metrics[camel] ?? metrics[snake]);
  };
  const exact = (n: number) => n;
  const micros = metric("cost_micros");
  const cost = micros === null ? null : micros / 1_000_000;
  const measured = options.conversionsMeasured !== false;
  return {
    cpa: measured ? ratio(cost, metric("conversions"), exact) : null,
    roas: measured ? ratio(metric("conversions_value"), cost, exact) : null,
    cpm: ratio(cost, metric("impressions"), (n) => n * 1000),
  };
}
