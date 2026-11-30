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
import { buildMetaSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";
import { getEntityConfig } from "../../src/mcp-server/tools/utils/entity-mapping.js";
import { MetaService } from "../../src/services/meta/meta-service.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;

// basis: Meta Marketing API "Currencies"
// (developers.facebook.com/docs/marketing-api/currencies, read 2026-11-30): each
// currency has an offset, 100 or 1, and the offset-1 codes are CLP, COP, CRC,
// HUF, ISK, IDR, JPY, KRW, PYG, TWD and VND. "Budgets" (…/bidding/overview/budgets,
// same date): budgets are in the account currency's minimum denomination.
describe("Meta snapshot money", () => {
  const daily = (currency: string) =>
    buildMetaSnapshot("campaign", "1", { daily_budget: "5000" }, {}, currency)?.budget.daily;

  it("passes an amount through where Meta's unit is the ISO 4217 minor unit", () => {
    for (const currency of ["USD", "EUR", "JPY", "KRW", "CLP", "ISK", "PYG", "VND"]) {
      expect(
        buildMetaSnapshot("campaign", "1", { daily_budget: "5000" }, {}, currency)?.budget.daily,
        currency
      ).toEqual({ amountMinor: 5000, currency });
    }
  });

  // A consumer writes `amountMinor` back as `daily_budget`, so the number must
  // stay in Meta's unit. Where that is not the ISO unit, the currency is stated
  // as unknown rather than the amount being read 100x or 10x wrong (#417).
  it("says XXX, and keeps Meta's number, where Meta's unit is not the ISO minor unit", () => {
    // Whole units at Meta, two decimals in ISO 4217; then hundredths at Meta,
    // three decimals in ISO 4217.
    for (const currency of ["COP", "CRC", "HUF", "IDR", "TWD", "BHD", "JOD"]) {
      expect(daily(currency), currency).toEqual({ amountMinor: 5000, currency: "XXX" });
    }
  });

  // The Currencies page's table is the only source for a currency's unit, so a
  // code it does not list is never assumed to count in hundredths.
  it("says XXX for a currency Meta's table does not list, whatever its ISO exponent", () => {
    for (const currency of ["GHS", "LKR", "ZMW", "KWD"]) {
      expect(daily(currency), currency).toEqual({ amountMinor: 5000, currency: "XXX" });
    }
  });

  it("labels the listed two-decimal currencies that Meta counts in hundredths", () => {
    for (const currency of ["DZD", "RSD", "SEK", "TRY", "UAH", "VES", "ZAR"]) {
      expect(daily(currency), currency).toEqual({ amountMinor: 5000, currency });
    }
  });

  it("leaves an amount in an unresolved currency as Meta sent it", () => {
    expect(daily("XXX")).toEqual({ amountMinor: 5000, currency: "XXX" });
  });

  it("states a requested budget the same way as a current one", () => {
    const after = buildMetaSnapshot(
      "campaign",
      "1",
      { daily_budget: "5000" },
      { daily_budget: 7000 },
      "HUF"
    );
    expect(after?.budget.daily).toEqual({ amountMinor: 7000, currency: "XXX" });
  });
});

describe("meta_get_entity currency", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  const campaign = { id: "1", name: "Spring", status: "ACTIVE", daily_budget: "5000" };

  const read = (entity: Record<string, unknown>, getAccountCurrency: ReturnType<typeof vi.fn>) => {
    mockResolveSessionServices.mockReturnValue({
      metaService: { getEntity: vi.fn().mockResolvedValue(entity), getAccountCurrency },
    });
    return getEntityLogic({ entityType: "campaign" as never, entityId: "1" }, context, {
      sessionId: "s",
    } as never);
  };

  it("labels the budget with the owning ad account's currency", async () => {
    const getAccountCurrency = vi.fn().mockResolvedValue("SEK");
    const result = await read({ ...campaign, account_id: "123" }, getAccountCurrency);

    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.accountId).toBe("123");
    expect(parsed.budget.daily).toEqual({ amountMinor: 5000, currency: "SEK" });
    expect(getAccountCurrency).toHaveBeenCalledWith("123", context);
  });

  it("says XXX, never USD, when the entity names no account or the lookup fails", async () => {
    const unnamed = await read(campaign, vi.fn());
    expect(unnamed.budget?.daily).toEqual({ amountMinor: 5000, currency: "XXX" });

    const failed = await read(
      { ...campaign, account_id: "123" },
      vi.fn().mockRejectedValue(new Error("403"))
    );
    expect(failed.budget?.daily).toEqual({ amountMinor: 5000, currency: "XXX" });
  });

  it.each(["campaign", "adSet", "ad"] as const)(
    "asks Graph for the %s's account_id by default",
    (entityType) => {
      expect(getEntityConfig(entityType).defaultFields).toContain("account_id");
    }
  );
});

describe("MetaService.getAccountCurrency", () => {
  // basis: Graph API AdAccount node `GET /act_{id}?fields=currency`
  // (tests/fixtures/graph-v26-spec.json lists AdAccount.currency).
  it("reads each ad account's currency once", async () => {
    const get = vi.fn().mockResolvedValue({ currency: "SEK", id: "act_123" });
    const service = new MetaService(
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
      { quotaUser: "u", get } as never,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    );

    await expect(service.getAccountCurrency("123")).resolves.toBe("SEK");
    await expect(service.getAccountCurrency("act_123")).resolves.toBe("SEK");

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/act_123", { fields: "currency" }, undefined);
  });
});
