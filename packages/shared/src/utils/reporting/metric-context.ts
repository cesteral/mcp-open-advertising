// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";

/**
 * The basis a reporting response's numbers were computed on.
 *
 * `computeMetrics()` returns `{ cpa, roas, cpm, ctr, cpc }` and nothing else, and
 * each server normalizes platform field names and units before calling it — so by
 * the time a number reaches the client, the basis it was computed on has been
 * discarded. An agent calling two platforms in one turn gets two `cpa` values
 * that look directly comparable and are not: different attribution windows,
 * potentially different account currencies and timezones. Summing or averaging
 * them produces a confidently wrong number with nothing in either payload
 * signalling the mismatch.
 *
 * The only defense before this was one prose line duplicated across ten copies of
 * `cross-platform-campaign-setup.prompt.ts` ("cross-platform CPA comparisons are
 * directional"). MCP prompts are opt-in, so nothing makes a client read it before
 * calling a reporting tool — and it puts a correctness constraint in prose, which
 * is what the rest of the governance design deliberately refuses to do.
 *
 * Emitted once per response, NOT per row: `ComputedMetricRow` is
 * `Record<string, string>`, so a nested object cannot be a row value, and
 * repeating identical basis fields across 10k rows is pure bloat.
 */

/**
 * The computed metrics derived from conversion counts, and therefore the only
 * ones an attribution window governs.
 *
 * `cpm`, `ctr` and `cpc` come from impressions and clicks — they carry no
 * attribution window at all, and tagging them with one would be misinformation.
 * Kept beside `computeMetrics` in spirit: if a conversion-derived metric is ever
 * added there, it belongs here too.
 */
export const CONVERSION_DERIVED_METRICS = ["cpa", "roas"] as const;

export const MetricContextSchema = z.object({
  source: z.string().describe("Platform the metrics were read from, e.g. `google_ads`, `meta_ads`"),
  currency: z
    .string()
    .optional()
    .describe(
      "ISO currency the monetary metrics are denominated in. ABSENT means the server could not determine it — never assume a default."
    ),
  timezone: z
    .string()
    .optional()
    .describe(
      "IANA timezone the reporting day boundaries were drawn on. ABSENT means undetermined."
    ),
  dateRange: z
    .object({
      start: z.string().describe("Inclusive start, YYYY-MM-DD"),
      end: z.string().describe("Inclusive end, YYYY-MM-DD"),
    })
    .optional()
    .describe("Resolved reporting window. Absent when the request used an unresolved preset."),
  conversionEvent: z
    .string()
    .optional()
    .describe(
      "What the conversions behind CPA and ROAS are. ABSENT means the server was not told or cannot tell. Compare or add conversions only where this names the same event."
    ),
  maturity: z
    .object({
      state: z
        .enum(["incomplete", "provisional", "settled"])
        .describe(
          "incomplete: the window holds a day that is not certainly over. provisional: its days are over, but conversions can still be added. settled: the platform no longer changes it"
        ),
      finalAfter: z
        .string()
        .optional()
        .describe("YYYY-MM-DD: the last date on which these figures can still change"),
      note: z.string().describe("Say this with the figures"),
    })
    .optional()
    .describe(
      "How final the figures are. ABSENT means not established, never that they are final."
    ),
  conversionBasis: z
    .object({
      attributionWindow: z
        .string()
        .describe("Platform-native window string, e.g. `7d_click,1d_view`"),
      appliesTo: z
        .array(z.string())
        .describe(
          "The metrics this window governs. Conversion-derived only — CPM/CTR/CPC are not attributed."
        ),
    })
    .optional()
    .describe(
      "Attribution basis for conversion-derived metrics. ABSENT means the window is not known to this server — commonly because the caller did not specify one and the platform applied an account default."
    ),
});

export type MetricContext = z.infer<typeof MetricContextSchema>;

/** How long a platform goes on adding to a day's figures, in its own documentation's terms. */
export interface SettlingRule {
  days: number;
  /** One sentence for a person. */
  note: string;
}

const MS_PER_DAY = 86_400_000;

/** The last zone on Earth to finish a day: a day over there is over everywhere. */
const LAST_ZONE = "Etc/GMT+12";

function dayInZone(at: Date, timeZone: string): string | null {
  try {
    // The sv-SE locale writes a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(at);
  } catch {
    return null;
  }
}

/** How final figures up to and including `lastDay` are, or undefined where that is not known. */
function maturityOf(
  lastDay: string | undefined,
  timezone: string | undefined,
  settling: SettlingRule | undefined,
  now: Date
): MetricContext["maturity"] {
  if (!lastDay || Number.isNaN(Date.parse(lastDay))) return undefined;
  const known = timezone ? dayInZone(now, timezone) : null;
  const today = known ?? dayInZone(now, LAST_ZONE)!;
  const finalAfter = settling
    ? new Date(Date.parse(lastDay) + settling.days * MS_PER_DAY).toISOString().slice(0, 10)
    : undefined;
  const last = finalAfter ? { finalAfter } : {};
  const also = settling ? ` ${settling.note}` : "";
  if (lastDay >= today) {
    return {
      state: "incomplete",
      ...last,
      note: known
        ? `The window includes today in the account's time zone, which is not over.${also}`
        : `The account's time zone is not known, and ${lastDay} is not over in every time zone, so the last day may be a part one.${also}`,
    };
  }
  if (!settling || !finalAfter) return undefined;
  return finalAfter >= today
    ? {
        state: "provisional",
        finalAfter,
        note: `${settling.note} A later window has had less time to collect conversions than an earlier one, so a rise in CPA between them can be delay.`,
      }
    : {
        state: "settled",
        finalAfter,
        note: "By the platform's own documentation these figures no longer change.",
      };
}

/**
 * Assemble a {@link MetricContext}, omitting every field the caller could not
 * determine.
 *
 * Omission is deliberate and load-bearing. A guessed currency or a default
 * attribution window is worse than silence: it is indistinguishable from a known
 * one, so a client cannot tell "these agree" from "nobody checked". Absence lets
 * a client refuse to combine results whose basis it cannot establish, which is
 * the whole point of publishing this.
 *
 * Pass `undefined` for anything unknown rather than substituting a plausible
 * value.
 */
export function buildMetricContext(params: {
  source: string;
  currency?: string;
  timezone?: string;
  dateRange?: { start?: string; end?: string };
  /** Platform-native window, when the server actually knows it. */
  attributionWindow?: string;
  /** The one event, or the platform's own conversion column, the conversions are. */
  conversionEvent?: string;
  /** The last day the rows cover, where it is known and `dateRange` is not. */
  lastDay?: string;
  settling?: SettlingRule;
  now?: Date;
}): MetricContext {
  const { source, currency, timezone, dateRange, attributionWindow, conversionEvent } = params;

  // A half-known range is not a range. Emitting one end would read as a resolved
  // window that happens to be open-ended, which is a different claim.
  const resolvedRange =
    dateRange?.start && dateRange.end ? { start: dateRange.start, end: dateRange.end } : undefined;

  const maturity = maturityOf(
    resolvedRange?.end ?? params.lastDay,
    timezone,
    params.settling,
    params.now ?? new Date()
  );

  return {
    source,
    ...(currency ? { currency } : {}),
    ...(timezone ? { timezone } : {}),
    ...(resolvedRange ? { dateRange: resolvedRange } : {}),
    ...(conversionEvent ? { conversionEvent } : {}),
    ...(maturity ? { maturity } : {}),
    ...(attributionWindow
      ? {
          conversionBasis: {
            attributionWindow,
            appliesTo: [...CONVERSION_DERIVED_METRICS],
          },
        }
      : {}),
  };
}
