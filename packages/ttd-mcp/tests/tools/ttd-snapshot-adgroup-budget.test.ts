// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import {
  buildTtdSnapshot,
  snapshotFromTtdEntity,
} from "../../src/mcp-server/tools/utils/capture-snapshot.js";
import { resolveTtdDispatchedCapability } from "../../src/mcp-server/tools/utils/dry-run.js";

// The shape TTD's GET /v3/adgroup returns: budgets under RTBAttributes.BudgetSettings.
const adGroup = {
  AdGroupId: "ag_1",
  CampaignId: "camp_1",
  AdGroupName: "Group",
  IsEnabled: false,
  Availability: "Available",
  RTBAttributes: {
    BudgetSettings: {
      Budget: { Amount: 0, CurrencyCode: "EUR" },
      DailyBudget: { Amount: 0.03, CurrencyCode: "EUR" },
      PacingMode: "Off",
    },
    BaseBidCPM: { Amount: 11, CurrencyCode: "EUR" },
  },
};

describe("TTD ad group snapshot budget", () => {
  it("reads both budgets from RTBAttributes.BudgetSettings", () => {
    expect(buildTtdSnapshot("adGroup", "ag_1", adGroup, {})?.budget).toEqual({
      daily: { amountMinor: 3, currency: "EUR" },
      lifetime: { amountMinor: 0, currency: "EUR" },
    });
  });

  it("lays a patch's budget over the current one, keeping what it does not name", () => {
    const patch = {
      RTBAttributes: { BudgetSettings: { DailyBudget: { Amount: 5, CurrencyCode: "EUR" } } },
    };
    expect(buildTtdSnapshot("adGroup", "ag_1", adGroup, patch)?.budget).toEqual({
      daily: { amountMinor: 500, currency: "EUR" },
      lifetime: { amountMinor: 0, currency: "EUR" },
    });
  });

  it("leaves both null when the ad group names no budget", () => {
    const { RTBAttributes: _omit, ...bare } = adGroup;
    expect(buildTtdSnapshot("adGroup", "ag_1", bare, {})?.budget).toEqual({
      daily: null,
      lifetime: null,
    });
  });

  it("a top-level DailyBudget on an ad group is not its budget", () => {
    const misplaced = { AdGroupName: "Group", DailyBudget: { Amount: 9, CurrencyCode: "EUR" } };
    expect(buildTtdSnapshot("adGroup", "ag_1", misplaced, {})?.budget.daily).toBeNull();
  });

  it("an entity carrying only budget settings still yields a snapshot", () => {
    const onlyBudget = { RTBAttributes: adGroup.RTBAttributes };
    expect(snapshotFromTtdEntity("adGroup", "ag_1", onlyBudget)?.budget.daily).toEqual({
      amountMinor: 3,
      currency: "EUR",
    });
  });

  it("an ad group budget change dispatches as update_budget", () => {
    const data = {
      RTBAttributes: { BudgetSettings: { DailyBudget: { Amount: 5, CurrencyCode: "EUR" } } },
    };
    expect(resolveTtdDispatchedCapability("adGroup", data).operation).toBe("update_budget");
    expect(
      resolveTtdDispatchedCapability("adGroup", { RTBAttributes: { BaseBidCPM: { Amount: 1 } } })
        .operation
    ).toBe("update");
  });
});
