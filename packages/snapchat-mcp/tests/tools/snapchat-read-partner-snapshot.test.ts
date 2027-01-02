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
import { SnapchatService } from "../../src/services/snapchat/snapchat-service.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;

const campaign = {
  id: "c1",
  name: "Spring",
  ad_account_id: "acct_1",
  status: "PAUSED",
  daily_budget_micro: 1_500_000_000,
};

const read = (entityType: string, service: Record<string, unknown>) => {
  mockResolveSessionServices.mockReturnValue({
    snapchatService: service,
    boundAdAccountId: "acct_1",
  });
  return getEntityLogic(
    { entityType: entityType as never, adAccountId: "acct_1", entityId: "c1" },
    context,
    { sessionId: "s" } as never
  );
};

describe("snapchat_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level, in the ad account's currency", async () => {
    const result = await read("campaign", {
      getEntity: vi.fn().mockResolvedValue(campaign),
      getAccountCurrency: vi.fn().mockResolvedValue("JPY"),
    });

    expect(result.entity).toEqual(campaign);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("c1");
    expect(parsed.status.canonical).toBe("paused");
    expect(parsed.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
  });

  it.each([
    ["campaign", "lifetime_spend_cap_micro", "lifetime_budget_micro"],
    ["adGroup", "lifetime_budget_micro", "lifetime_spend_cap_micro"],
  ])("states a %s's lifetime amount from %s", async (entityType, field, other) => {
    const result = await read(entityType, {
      getEntity: vi.fn().mockResolvedValue({ id: "c1", status: "PAUSED", [field]: 2_000_000_000 }),
      getAccountCurrency: vi.fn().mockResolvedValue("USD"),
    });
    expect(result.budget?.lifetime).toEqual({ amountMinor: 200_000, currency: "USD" });

    // The other kind's field is not this kind's budget.
    const wrong = await read(entityType, {
      getEntity: vi.fn().mockResolvedValue({ id: "c1", status: "PAUSED", [other]: 2_000_000_000 }),
      getAccountCurrency: vi.fn().mockResolvedValue("USD"),
    });
    expect(wrong.budget?.lifetime).toBeNull();
  });

  it("says XXX, never USD, when the currency cannot be read", async () => {
    const result = await read("campaign", {
      getEntity: vi.fn().mockResolvedValue(campaign),
      getAccountCurrency: vi.fn().mockRejectedValue(new Error("403")),
    });
    expect(result.budget?.daily).toEqual({ amountMinor: 150_000, currency: "XXX" });
  });

  it("returns only entity + timestamp for a kind outside governance", async () => {
    const result = await read("creative", {
      getEntity: vi.fn().mockResolvedValue({ id: "c1" }),
      getAccountCurrency: vi.fn(),
    });
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });
});

describe("SnapchatService.getAccountCurrency", () => {
  // basis: Snapchat Marketing API "Get a Specific Ad Account": GET /v1/adaccounts/{id}
  // returns `adaccounts[].adaccount.currency` (types.ts `SnapchatAdAccount.currency`).
  it("reads the session ad account's currency once", async () => {
    const get = vi.fn().mockResolvedValue({
      request_status: "SUCCESS",
      adaccounts: [{ sub_request_status: "SUCCESS", adaccount: { id: "acct_1", currency: "SEK" } }],
    });
    const service = new SnapchatService({ quotaUser: "u", get } as never, "org_1", "acct_1", {
      consume: vi.fn().mockResolvedValue(undefined),
    } as never);

    await expect(service.getAccountCurrency()).resolves.toBe("SEK");
    await expect(service.getAccountCurrency()).resolves.toBe("SEK");

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/v1/adaccounts/acct_1", {}, undefined);
  });
});
