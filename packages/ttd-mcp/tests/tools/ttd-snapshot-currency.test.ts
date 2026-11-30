// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { buildTtdSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

describe("TTD snapshot money", () => {
  const daily = (DailyBudget: Record<string, unknown>) =>
    buildTtdSnapshot("campaign", "c1", { DailyBudget }, {})?.budget.daily;

  it("uses the currency's ISO 4217 exponent", () => {
    expect(daily({ Amount: 1500, CurrencyCode: "JPY" })).toEqual({
      amountMinor: 1500,
      currency: "JPY",
    });
    expect(daily({ Amount: 1.5, CurrencyCode: "KWD" })).toEqual({
      amountMinor: 1500,
      currency: "KWD",
    });
    expect(daily({ Amount: 1500, CurrencyCode: "HUF" })).toEqual({
      amountMinor: 150_000,
      currency: "HUF",
    });
  });

  it("says XXX, never USD, for a budget that names no currency", () => {
    expect(daily({ Amount: 100 })).toEqual({ amountMinor: 10_000, currency: "XXX" });
  });
});
