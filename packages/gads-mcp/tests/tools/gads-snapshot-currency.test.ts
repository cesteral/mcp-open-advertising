// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { buildGAdsSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

describe("Google Ads snapshot money", () => {
  const daily = (currency: string) =>
    buildGAdsSnapshot("campaignBudget", "1", "5", { amountMicros: "1500000000" }, currency)?.budget
      .daily?.amountMinor;

  it("uses ISO 4217 exponents, not the digits Intl displays", () => {
    expect(daily("JPY")).toBe(1500);
    expect(daily("KWD")).toBe(1_500_000);
    // Intl shows HUF and IQD with no decimals; ISO 4217 gives them 2 and 3.
    expect(daily("HUF")).toBe(150_000);
    expect(daily("IQD")).toBe(1_500_000);
    expect(daily("XXX")).toBe(150_000);
  });
});
