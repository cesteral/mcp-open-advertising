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
import { PinterestService } from "../../src/services/pinterest/pinterest-service.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;

const adGroup = {
  id: "g1",
  name: "Spring",
  ad_account_id: "acct_1",
  status: "ACTIVE",
  budget_in_micro_currency: 1_500_000_000,
  budget_type: "DAILY",
};

const read = (entityType: string, service: Record<string, unknown>) => {
  mockResolveSessionServices.mockReturnValue({
    pinterestService: service,
    boundAdAccountId: "acct_1",
  });
  return getEntityLogic(
    { entityType: entityType as never, adAccountId: "acct_1", entityId: "g1" },
    context,
    { sessionId: "s" } as never
  );
};

describe("pinterest_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level, in the ad account's currency", async () => {
    const getAccountCurrency = vi.fn().mockResolvedValue("JPY");
    const result = await read("adGroup", {
      getEntity: vi.fn().mockResolvedValue(adGroup),
      getAccountCurrency,
    });

    expect(result.entity).toEqual(adGroup);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("g1");
    expect(parsed.status.canonical).toBe("active");
    expect(parsed.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
    expect(getAccountCurrency).toHaveBeenCalledWith("acct_1", context);
  });

  it("says XXX, never USD, when the currency cannot be read", async () => {
    const result = await read("adGroup", {
      getEntity: vi.fn().mockResolvedValue(adGroup),
      getAccountCurrency: vi.fn().mockRejectedValue(new Error("403")),
    });
    expect(result.budget?.daily).toEqual({ amountMinor: 150_000, currency: "XXX" });
  });

  it("returns only entity + timestamp for a kind outside governance", async () => {
    const result = await read("creative", {
      getEntity: vi.fn().mockResolvedValue({ id: "g1" }),
      getAccountCurrency: vi.fn(),
    });
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });
});

describe("PinterestService.getAccountCurrency", () => {
  // basis: Pinterest API v5 `ad_accounts/get`: GET /v5/ad_accounts/{ad_account_id}
  // returns `AdAccount.currency` (src/generated/types.ts, from Pinterest's OpenAPI).
  it("reads each ad account's currency once", async () => {
    const get = vi.fn().mockResolvedValue({ id: "acct_1", currency: "SEK" });
    const service = new PinterestService(
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
      { quotaUser: "u", get } as never,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    );

    await expect(service.getAccountCurrency("acct_1")).resolves.toBe("SEK");
    await expect(service.getAccountCurrency("acct_1")).resolves.toBe("SEK");

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/v5/ad_accounts/acct_1", {}, undefined);
  });
});
