// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NormalizedEntitySnapshotSchema } from "@cesteral/shared";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { getEntityLogic } from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import { getCommitmentLogic } from "../../src/mcp-server/tools/definitions/get-commitment.tool.js";
import { buildAmazonDspSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";
import { buildCommitmentSnapshot } from "../../src/mcp-server/tools/utils/commitment-dry-run.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;
const sdk = { sessionId: "s" } as never;

const budgets = (value: number, currencyCode?: string) => [
  {
    budgetType: "MONETARY",
    budgetValue: {
      monetaryBudgetValue: {
        monetaryBudget: { value, ...(currencyCode ? { currencyCode } : {}) },
      },
    },
    recurrenceTimePeriod: "DAILY",
  },
];

const order = { campaignId: "o1", name: "Spring", state: "PAUSED", budgets: budgets(1500, "JPY") };

describe("amazon_dsp_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  const read = (entityType: string, entity: Record<string, unknown>) => {
    mockResolveSessionServices.mockReturnValue({
      amazonDspService: { getEntity: vi.fn().mockResolvedValue(entity) },
      boundProfileId: "p1",
    });
    return getEntityLogic(
      { entityType: entityType as never, profileId: "p1", accountId: "a1", entityId: "o1" },
      context,
      sdk
    );
  };

  it("returns a snapshot at the top level, under the account it read", async () => {
    const result = await read("order", order);

    expect(result.entity).toEqual(order);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("o1");
    expect(parsed.accountId).toBe("a1");
    expect(parsed.status.canonical).toBe("paused");
    expect(parsed.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
  });

  it("names the Amazon Ads profile the read ran under, beside the account", async () => {
    const result = await read("order", order);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.profileId).toBe("p1");
    expect(parsed.accountId).toBe("a1");
  });

  it("returns only entity + timestamp for a kind outside governance", async () => {
    const result = await read("target", { targetId: "o1" });
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });
});

describe("amazon_dsp_get_commitment as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level beside the commitment", async () => {
    const commitment = {
      commitmentId: "cm1",
      commitmentName: "Q1",
      committedSpend: 1.5,
      currencyCode: "KWD",
    };
    mockResolveSessionServices.mockReturnValue({
      amazonDspV1Service: { getCommitment: vi.fn().mockResolvedValue(commitment) },
      boundProfileId: "p1",
    });
    const result = await getCommitmentLogic({ profileId: "p1", commitmentId: "cm1" }, context, sdk);

    expect(result.commitment).toEqual(commitment);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.entityKind).toBe("commitment");
    expect(parsed.platformEntityId).toBe("cm1");
    expect(parsed.accountId).toBe("p1");
    expect(parsed.budget.lifetime).toEqual({ amountMinor: 1500, currency: "KWD" });
  });
});

describe("Amazon DSP snapshot money", () => {
  it("uses the currency's ISO 4217 exponent", () => {
    const entity = buildAmazonDspSnapshot("order", "o1", { budgets: budgets(1.5, "KWD") }, {});
    expect(entity?.budget.daily).toEqual({ amountMinor: 1500, currency: "KWD" });
  });

  // A create payload carries no `currencyCode` and nothing else names the
  // advertiser's currency, so an entity keeps its "USD" fallback.
  it("falls back to USD for an entity, and says XXX for a commitment", () => {
    const entity = buildAmazonDspSnapshot("order", "o1", { budgets: budgets(100) }, {});
    expect(entity?.budget.daily).toEqual({ amountMinor: 10_000, currency: "USD" });

    const commitment = buildCommitmentSnapshot("cm1", "p1", { committedSpend: 100 }, {});
    expect(commitment.budget.lifetime).toEqual({ amountMinor: 10_000, currency: "XXX" });
  });
});

describe("Amazon DSP campaign flight budgets", () => {
  const flight = (value: number, currencyCode?: string) => ({
    startDateTime: "2026-01-01T00:00:00Z",
    endDateTime: "2026-01-31T23:59:00Z",
    budget: {
      budgetType: "MONETARY",
      budgetValue: {
        monetaryBudgetValue: { monetaryBudget: { value, ...(currencyCode && { currencyCode }) } },
      },
    },
  });

  // basis: live Amazon, 2026-12-11 — a DSP campaign read through
  // POST /adsApi/v1/query/campaigns carried budgets: [] and its money on
  // flights[].budget (one flight carrying value and currencyCode).
  it("reports the sum of the flight budgets as lifetime when budgets[] names none", () => {
    const snap = buildAmazonDspSnapshot(
      "order",
      "o1",
      { budgets: [], flights: [flight(1, "EUR"), flight(2.5, "EUR")] },
      {}
    );
    expect(snap?.budget).toEqual({ daily: null, lifetime: { amountMinor: 350, currency: "EUR" } });
  });

  it("keeps an explicit LIFETIME budget over the flight sum", () => {
    const snap = buildAmazonDspSnapshot(
      "order",
      "o1",
      {
        budgets: [
          {
            budgetType: "MONETARY",
            recurrenceTimePeriod: "LIFETIME",
            budgetValue: {
              monetaryBudgetValue: { monetaryBudget: { value: 10, currencyCode: "EUR" } },
            },
          },
        ],
        flights: [flight(1, "EUR")],
      },
      {}
    );
    expect(snap?.budget.lifetime).toEqual({ amountMinor: 1000, currency: "EUR" });
  });

  it("uses a patch's flights for the dry-run post-state, in the current entity's currency", () => {
    const snap = buildAmazonDspSnapshot(
      "order",
      "o1",
      { flights: [flight(1, "EUR")] },
      { flights: [flight(4)] }
    );
    expect(snap?.budget.lifetime).toEqual({ amountMinor: 400, currency: "EUR" });
  });

  it("leaves lifetime unknown when flights disagree on currency or a flight has no amount", () => {
    const mixed = buildAmazonDspSnapshot(
      "order",
      "o1",
      { flights: [flight(1, "EUR"), flight(1, "GBP")] },
      {}
    );
    expect(mixed?.budget.lifetime).toBeNull();
    const missing = buildAmazonDspSnapshot(
      "order",
      "o1",
      { flights: [flight(1, "EUR"), { startDateTime: "2026-02-01T00:00:00Z" }] },
      {}
    );
    expect(missing?.budget.lifetime).toBeNull();
  });

  it("does not read flights on a line item", () => {
    const snap = buildAmazonDspSnapshot("lineItem", "l1", { flights: [flight(1, "EUR")] }, {});
    expect(snap?.budget.lifetime).toBeNull();
  });
});

describe("Amazon DSP snapshot parents", () => {
  it("names a line item's campaign (Unified campaignId)", () => {
    const snap = buildAmazonDspSnapshot(
      "lineItem",
      "592345678901234",
      { adGroupId: "592345678901234", campaignId: "581234567890123", state: "PAUSED" },
      {},
      "5550001112223"
    );
    expect(snap?.parents).toEqual([{ kind: "campaign", id: "581234567890123" }]);
    expect(() => NormalizedEntitySnapshotSchema.parse(snap)).not.toThrow();
  });

  it("omits parents when the line item names no campaign, and on an order", () => {
    const lineItem = buildAmazonDspSnapshot("lineItem", "1", { state: "PAUSED" }, {});
    expect(lineItem).not.toHaveProperty("parents");
    const order = buildAmazonDspSnapshot("order", "2", { state: "PAUSED" }, {});
    expect(order).not.toHaveProperty("parents");
  });
});
