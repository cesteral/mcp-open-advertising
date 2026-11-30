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
