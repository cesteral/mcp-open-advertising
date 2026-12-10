// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { buildDv360Snapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

// basis: DV360 API v4 `Campaign.campaignFlight` (`CampaignFlight.plannedDates`: DateRange,
// `plannedSpendAmountMicros`: int64 micros of the advertiser currency) and
// `InsertionOrder.budget.budgetSegments[].dateRange`. Shapes taken from a live read on
// 2026-12-10.
const date = (year: number, month: number, day: number) => ({ year, month, day });

const campaign = {
  campaignId: "55691067",
  advertiserId: "1472139",
  displayName: "Q2 2025 Brand Awareness",
  entityStatus: "ENTITY_STATUS_ACTIVE",
  campaignFlight: {
    plannedSpendAmountMicros: "100000000",
    plannedDates: { startDate: date(2025, 6, 1), endDate: date(2025, 8, 31) },
  },
};

describe("DV360 campaign snapshot budget and schedule", () => {
  const ids = { advertiserId: "1472139", campaignId: "55691067" };

  it("reads the schedule from campaignFlight.plannedDates", () => {
    const s = buildDv360Snapshot("campaign", ids, campaign, campaign, "USD");
    expect(s?.schedule).toEqual({ startAt: "2025-06-01", endAt: "2025-08-31" });
  });

  it("reports plannedSpendAmountMicros as a lifetime budget in minor units", () => {
    const s = buildDv360Snapshot("campaign", ids, campaign, campaign, "USD");
    expect(s?.budget?.lifetime).toEqual({ amountMinor: 10000, currency: "USD" });
    expect(s?.budget?.segments).toBeNull();
  });

  it("uses the currency's own exponent and never defaults one", () => {
    const jpy = buildDv360Snapshot("campaign", ids, campaign, campaign, "JPY");
    expect(jpy?.budget?.lifetime).toEqual({ amountMinor: 100, currency: "JPY" });
    const unknown = buildDv360Snapshot("campaign", ids, campaign, campaign, "ZZZ");
    expect(unknown?.budget?.lifetime?.currency).toBe("XXX");
  });

  it("leaves budget and schedule null when the campaign names none", () => {
    const bare = { ...campaign, campaignFlight: undefined };
    const s = buildDv360Snapshot("campaign", ids, bare, bare, "USD");
    expect(s?.budget?.lifetime).toBeNull();
    expect(s?.schedule).toEqual({ startAt: null, endAt: null });
  });
});

describe("DV360 insertion order snapshot schedule", () => {
  const ids = { advertiserId: "1472139", insertionOrderId: "1021149753" };
  const io = (segments: unknown[]) => ({
    insertionOrderId: "1021149753",
    campaignId: "55697691",
    displayName: "IO",
    entityStatus: "ENTITY_STATUS_PAUSED",
    budget: { budgetSegments: segments },
  });

  it("spans the earliest segment start to the latest segment end", () => {
    const entity = io([
      {
        budgetAmountMicros: "1000000",
        dateRange: { startDate: date(2025, 7, 1), endDate: date(2025, 8, 31) },
      },
      {
        budgetAmountMicros: "2000000",
        dateRange: { startDate: date(2025, 6, 1), endDate: date(2025, 6, 30) },
      },
    ]);
    const s = buildDv360Snapshot("insertionOrder", ids, entity, entity, "USD");
    expect(s?.schedule).toEqual({ startAt: "2025-06-01", endAt: "2025-08-31" });
  });

  it("stays null without segment dates", () => {
    const entity = io([{ budgetAmountMicros: "1000000" }]);
    const s = buildDv360Snapshot("insertionOrder", ids, entity, entity, "USD");
    expect(s?.schedule).toEqual({ startAt: null, endAt: null });
  });
});
