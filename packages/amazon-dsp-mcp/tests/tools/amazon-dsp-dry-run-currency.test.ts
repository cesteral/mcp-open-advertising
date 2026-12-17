// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it, vi } from "vitest";
import {
  runAmazonDspCreateDryRun,
  runAmazonDspDuplicateDryRun,
} from "../../src/mcp-server/tools/utils/dry-run.js";
import { monetaryBudget } from "../../src/testkit/fixtures/unified-shapes.js";

/**
 * A create payload names no currency (`currencyCode` is read-only), so the dry
 * run's expected post-state reads it from an entity that does: a duplicate's
 * source, a line item's parent campaign. Live 2026-12-11 a duplicate dry run
 * labelled a non-USD campaign's budget USD.
 */
const ctx = { requestId: "currency" } as any;
const ACCOUNT = "5550001112223";

function eurCampaign(): Record<string, unknown> {
  return {
    campaignId: "581234567890123",
    name: "Source",
    state: "PAUSED",
    budgets: [],
    flights: [
      {
        flightId: "f1",
        startDateTime: "2026-01-01T00:00:00Z",
        endDateTime: "2026-12-31T00:00:00Z",
        budget: {
          budgetType: "MONETARY",
          budgetValue: {
            monetaryBudgetValue: { monetaryBudget: { value: 100, currencyCode: "EUR" } },
          },
        },
      },
    ],
    optimizations: {
      bidSettings: { bidStrategy: "SPEND_BUDGET_IN_FULL" },
      goalSettings: { kpi: "ROAS" },
    },
  };
}

describe("Amazon DSP dry-run currency", () => {
  it("a duplicate keeps the source's currency", async () => {
    const service = { getEntity: vi.fn(async () => eurCampaign()) };
    const result = await runAmazonDspDuplicateDryRun(
      { entityType: "order", accountId: ACCOUNT, entityId: "581234567890123" },
      service,
      ctx
    );
    expect(result.expectedPostState?.budget.lifetime).toEqual({
      amountMinor: 10_000,
      currency: "EUR",
    });
  });

  it("a line-item create takes its parent campaign's currency", async () => {
    const service = { getEntity: vi.fn(async () => eurCampaign()) };
    const result = await runAmazonDspCreateDryRun(
      {
        entityType: "lineItem",
        accountId: ACCOUNT,
        data: {
          name: "TEST",
          campaignId: "581234567890123",
          budgets: [monetaryBudget(50, "LIFETIME")],
        },
      },
      service,
      ctx
    );
    expect(service.getEntity).toHaveBeenCalledWith("order", ACCOUNT, "581234567890123", ctx);
    expect(result.expectedPostState?.budget.lifetime).toEqual({
      amountMinor: 5_000,
      currency: "EUR",
    });
  });

  it("a line-item create keeps the USD fallback when the parent read fails", async () => {
    const service = { getEntity: vi.fn(async () => Promise.reject(new Error("boom"))) };
    const result = await runAmazonDspCreateDryRun(
      {
        entityType: "lineItem",
        accountId: ACCOUNT,
        data: {
          name: "TEST",
          campaignId: "581234567890123",
          budgets: [monetaryBudget(50, "LIFETIME")],
        },
      },
      service,
      ctx
    );
    expect(result.expectedPostState?.budget.lifetime?.currency).toBe("USD");
  });

  it("an order create reads nothing", async () => {
    const service = { getEntity: vi.fn() };
    await runAmazonDspCreateDryRun(
      { entityType: "order", accountId: ACCOUNT, data: { name: "TEST", flights: [] } },
      service,
      ctx
    );
    expect(service.getEntity).not.toHaveBeenCalled();
  });
});
