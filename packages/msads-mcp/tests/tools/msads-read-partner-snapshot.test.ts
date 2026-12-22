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
import { buildMsAdsSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;

const campaign = { Id: 55, Name: "Spring", Status: "Active", DailyBudget: 1500 };

const read = (entityType: string, entities: unknown[], currency: ReturnType<typeof vi.fn>) => {
  mockResolveSessionServices.mockReturnValue({
    boundAccountId: "9",
    msadsService: {
      getEntity: vi.fn().mockResolvedValue({ entities }),
      getAccountCurrency: currency,
      getAccountId: () => "9",
    },
  });
  return getEntityLogic(
    {
      entityType: entityType as never,
      entityId: "55",
      accountId: "9",
      campaignId: "1",
      adGroupId: "2",
    },
    context,
    { sessionId: "s" } as never
  );
};

describe("msads_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level, in the account's currency", async () => {
    const result = await read("campaign", [campaign], vi.fn().mockResolvedValue("HUF"));

    expect(result.entity).toEqual(campaign);
    expect(result.entityType).toBe("campaign");
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("55");
    expect(parsed.status.canonical).toBe("active");
    expect(parsed.budget.daily).toEqual({ amountMinor: 150_000, currency: "HUF" });
  });

  // Microsoft's entities carry no AccountId; the account is the one the read
  // was sent under (governance-layer #4742).
  it.each(["campaign", "adGroup", "ad", "budget"])(
    "names the session's account on a %s",
    async (entityType) => {
      const result = await read(entityType, [campaign], vi.fn().mockResolvedValue("SEK"));
      expect(NormalizedEntitySnapshotSchema.parse(result).accountId).toBe("9");
    }
  );

  it("returns no snapshot when the entity is not found", async () => {
    const currency = vi.fn();
    const result = await read("campaign", [], currency);
    expect(result.entity).toBeNull();
    expect(Object.keys(result).sort()).toEqual(["entity", "entityType", "timestamp"]);
    expect(currency).not.toHaveBeenCalled();
  });

  it("returns no snapshot for a kind outside governance", async () => {
    const result = await read("keyword", [{ Id: 55 }], vi.fn());
    expect(Object.keys(result).sort()).toEqual(["entity", "entityType", "timestamp"]);
  });
});

describe("Microsoft Ads snapshot money", () => {
  const daily = (currency: string) =>
    buildMsAdsSnapshot("campaign", "55", { DailyBudget: 1500 }, {}, currency)?.budget.daily
      ?.amountMinor;

  it("uses ISO 4217 exponents, not the digits Intl displays", () => {
    expect(daily("JPY")).toBe(1500);
    expect(daily("KWD")).toBe(1_500_000);
    expect(daily("HUF")).toBe(150_000);
    expect(daily("IQD")).toBe(1_500_000);
    expect(daily("XXX")).toBe(150_000);
  });
});
