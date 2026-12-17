// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { NormalizedEntitySnapshotSchema } from "@cesteral/shared";

import { buildMetaSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

// basis: Graph API Ad Set `bid_amount` is the bid cap, an integer in the account currency's offset
// unit (the same unit as `daily_budget`), returned only when the field is requested.
const adSet = { status: "ACTIVE", daily_budget: "5000", bid_amount: 250 };

describe("Meta snapshot bid", () => {
  it("reports an ad set's bid cap in the budget's unit and currency", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", adSet, {}, "USD");
    expect(snapshot?.bid).toEqual({ amount: { amountMinor: 250, currency: "USD" } });
    expect(NormalizedEntitySnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it("shows the bid a patch would set", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", adSet, { bid_amount: 300 }, "USD");
    expect(snapshot?.bid?.amount?.amountMinor).toBe(300);
  });

  it("leaves the bid out when the read-back did not carry the field (unknown, not none)", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", { status: "ACTIVE" }, {}, "USD");
    expect(snapshot).not.toHaveProperty("bid");
  });

  it("says there is no bid when the read-back says so", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", { ...adSet, bid_amount: null }, {}, "USD");
    expect(snapshot?.bid).toEqual({ amount: null });
  });

  it("never rescales a currency whose Meta unit is not the ISO one", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", adSet, {}, "XXX");
    expect(snapshot?.bid).toEqual({ amount: { amountMinor: 250, currency: "XXX" } });
  });

  it("carries a bid only for an ad set", () => {
    for (const type of ["campaign", "ad"]) {
      const snapshot = buildMetaSnapshot(type, "1", adSet, {}, "USD");
      expect(snapshot).not.toHaveProperty("bid");
    }
  });

  it("accepts the digit-string form Graph returns for money fields", () => {
    const snapshot = buildMetaSnapshot("adSet", "1", { ...adSet, bid_amount: "250" }, {}, "USD");
    expect(snapshot?.bid).toEqual({ amount: { amountMinor: 250, currency: "USD" } });
  });

  it("treats a malformed bid as unknown, never as no bid", () => {
    for (const bad of ["abc", "12abc", "2.5", "-5", "", NaN, 2.5, -5, {}, [], true, Infinity]) {
      const snapshot = buildMetaSnapshot("adSet", "1", { ...adSet, bid_amount: bad }, {}, "USD");
      expect(snapshot, String(bad)).not.toHaveProperty("bid");
    }
  });
});
