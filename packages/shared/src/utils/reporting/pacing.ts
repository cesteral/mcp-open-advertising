// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Pacing calculation utility.
 *
 * Computes actual vs expected spend rate for a campaign flight, determines
 * pacing status, and projects end-of-flight spend.
 *
 * Every `*_get_pacing_status` tool in the fleet (the twelve built by
 * `createPacingTool` and dbm's own) reaches this one function, so the statuses
 * mean the same thing on every platform (#519):
 *
 * - `NOT_APPLICABLE`: the budget is 0, so there is nothing to pace against. A
 *   positive spend against it adds the `SPEND_WITHOUT_BUDGET` warning rather than
 *   reporting the campaign as behind.
 * - `NOT_STARTED`: the flight starts after today (UTC). No ratio is computed.
 * - `ON_PACE` / `AHEAD` / `BEHIND` / `SEVERELY_BEHIND`: actual over expected spend.
 *
 * Invalid input (a date that is not a real calendar day, a flight that ends
 * before it starts, a negative or non-finite amount) throws a `RangeError`; the
 * tools reject it earlier, in their input schemas, with the same rules.
 */

/** Every status a pacing result can carry, in the order tools publish them. */
export const PACING_STATUS_VALUES = [
  "ON_PACE",
  "AHEAD",
  "BEHIND",
  "SEVERELY_BEHIND",
  "NOT_STARTED",
  "NOT_APPLICABLE",
] as const;

export type PacingStatusValue = (typeof PACING_STATUS_VALUES)[number];

/** Machine-readable codes of the warnings a pacing result can carry. */
export const PACING_WARNING_CODES = ["SPEND_WITHOUT_BUDGET"] as const;

export type PacingWarningCode = (typeof PACING_WARNING_CODES)[number];

export interface PacingWarning {
  code: PacingWarningCode;
  message: string;
}

export interface PacingInput {
  /** Amount spent so far in the flight (currency units) */
  spendToDate: number;
  /** Total campaign budget for the flight (currency units) */
  budgetTotal: number;
  /** Flight start date (YYYY-MM-DD) */
  flightStartDate: string;
  /** Flight end date (YYYY-MM-DD) */
  flightEndDate: string;
  /** Today's date (YYYY-MM-DD). Defaults to the current UTC date. */
  today?: string;
}

export interface PacingResult {
  /** Expected spend percentage at this point in the flight */
  expectedSpendPercent: number;
  /** Actual spend percentage of total budget (0 when the budget is 0) */
  actualSpendPercent: number;
  /** Ratio of actual / expected (1.0 = perfectly on pace; 0 when no ratio applies) */
  pacingRatio: number;
  /** Pacing status classification */
  status: PacingStatusValue;
  /** Projected total spend at end of flight based on current burn rate */
  projectedEndSpend: number;
  /** Calendar days elapsed since flight start (inclusive) */
  daysElapsed: number;
  /** Calendar days remaining until flight end */
  daysRemaining: number;
  /** Total calendar days in the flight */
  totalDays: number;
  /** Conditions the caller should see beside the status. Empty when there are none. */
  warnings: PacingWarning[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True when `value` is `YYYY-MM-DD` and names a real calendar day (so not `2026-02-30`). */
export function isIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Today's date in UTC, as `YYYY-MM-DD`: the "today" every pacing tool compares against. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Why a pacing input is invalid, or `undefined` when it is valid. The same rules
 * back the tools' input schemas and `calculatePacingStatus`'s own guard.
 */
export function pacingInputProblem(input: PacingInput): string | undefined {
  for (const key of ["flightStartDate", "flightEndDate"] as const) {
    if (!isIsoCalendarDate(input[key])) {
      return `${key} (${input[key]}) is not a calendar date in YYYY-MM-DD format.`;
    }
  }
  if (input.flightEndDate < input.flightStartDate) {
    return `flightEndDate (${input.flightEndDate}) is before flightStartDate (${input.flightStartDate}).`;
  }
  for (const key of ["spendToDate", "budgetTotal"] as const) {
    if (!Number.isFinite(input[key]) || input[key] < 0) {
      return `${key} (${input[key]}) must be a finite number of 0 or more.`;
    }
  }
  return undefined;
}

/**
 * Calculate pacing status for a campaign flight.
 *
 * @param input - Spend and flight date parameters
 * @returns Comprehensive pacing result with status and projections
 * @throws RangeError when the input is invalid (see `pacingInputProblem`)
 */
export function calculatePacingStatus(input: PacingInput): PacingResult {
  const problem = pacingInputProblem(input);
  if (problem) throw new RangeError(problem);

  const { spendToDate, budgetTotal, flightStartDate, flightEndDate } = input;
  const today = input.today ?? todayUtc();

  const totalDays = daysBetween(flightStartDate, flightEndDate) + 1;
  const noBudget = budgetTotal === 0;
  const warnings: PacingWarning[] =
    noBudget && spendToDate > 0
      ? [
          {
            code: "SPEND_WITHOUT_BUDGET",
            message: `Spend to date is ${spendToDate} against a budget of 0: the campaign has spent with no flight budget to pace against. Check the budget input (a daily-budget campaign has no lifetime budget) before acting on this result.`,
          },
        ]
      : [];

  // Pre-flight: flight hasn't started yet. A zero budget still reports
  // NOT_APPLICABLE, since there is nothing to pace whenever the flight runs.
  if (today < flightStartDate) {
    return {
      expectedSpendPercent: 0,
      actualSpendPercent: noBudget ? 0 : roundN((spendToDate / budgetTotal) * 100, 2),
      pacingRatio: 0,
      status: noBudget ? "NOT_APPLICABLE" : "NOT_STARTED",
      projectedEndSpend: 0,
      daysElapsed: 0,
      daysRemaining: totalDays,
      totalDays,
      warnings,
    };
  }

  // Use today or flight end, whichever is earlier
  const effectiveEndDate = today < flightEndDate ? today : flightEndDate;
  const daysPassed = daysBetween(flightStartDate, effectiveEndDate) + 1;
  const daysRemaining = Math.max(0, totalDays - daysPassed);

  const expectedSpendPercent = roundN((daysPassed / totalDays) * 100, 2);
  const dailySpendRate = spendToDate / daysPassed;
  const projectedEndSpend = roundN(spendToDate + dailySpendRate * daysRemaining, 2);

  if (noBudget) {
    return {
      expectedSpendPercent,
      actualSpendPercent: 0,
      pacingRatio: 0,
      status: "NOT_APPLICABLE",
      projectedEndSpend,
      daysElapsed: daysPassed,
      daysRemaining,
      totalDays,
      warnings,
    };
  }

  const actualSpendPercent = roundN((spendToDate / budgetTotal) * 100, 2);
  const pacingRatio = roundN(actualSpendPercent / expectedSpendPercent, 4);

  let status: PacingStatusValue;
  if (pacingRatio >= 0.95 && pacingRatio <= 1.05) {
    status = "ON_PACE";
  } else if (pacingRatio > 1.05) {
    status = "AHEAD";
  } else if (pacingRatio >= 0.8) {
    status = "BEHIND";
  } else {
    status = "SEVERELY_BEHIND";
  }

  return {
    expectedSpendPercent,
    actualSpendPercent,
    pacingRatio,
    status,
    projectedEndSpend,
    daysElapsed: daysPassed,
    daysRemaining,
    totalDays,
    warnings,
  };
}

function daysBetween(startDate: string, endDate: string): number {
  const start = new Date(startDate + "T00:00:00Z");
  const end = new Date(endDate + "T00:00:00Z");
  return Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
}

function roundN(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}
