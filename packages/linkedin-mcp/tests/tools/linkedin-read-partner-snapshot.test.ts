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
import { buildLinkedInSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;
const URN = "urn:li:sponsoredCampaign:1";

const campaign = {
  id: 1,
  name: "Spring",
  account: "urn:li:sponsoredAccount:9",
  status: "ACTIVE",
  dailyBudget: { amount: "1500", currencyCode: "JPY" },
};

const read = (entityType: string, entity: Record<string, unknown>) => {
  mockResolveSessionServices.mockReturnValue({
    linkedInService: { getEntity: vi.fn().mockResolvedValue(entity) },
  });
  return getEntityLogic(
    {
      entityType: entityType as never,
      entityUrn: URN,
      adAccountUrn: "urn:li:sponsoredAccount:9",
    },
    context,
    { sessionId: "s" } as never
  );
};

describe("linkedin_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level that the contract schema accepts", async () => {
    const result = await read("campaign", campaign);

    expect(result.entity).toEqual(campaign);
    expect(result.entityType).toBe("campaign");
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe(URN);
    expect(parsed.status.canonical).toBe("active");
    expect(parsed.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
  });

  it("returns no snapshot for a kind outside governance", async () => {
    const result = await read("campaignGroup", { id: 2, status: "ACTIVE" });
    expect(Object.keys(result).sort()).toEqual(["entity", "entityType", "timestamp"]);
  });
});

describe("LinkedIn snapshot money", () => {
  const budget = (dailyBudget: Record<string, unknown>) =>
    buildLinkedInSnapshot("campaign", URN, { dailyBudget }, {})?.budget.daily;

  it("uses the currency's ISO 4217 exponent", () => {
    expect(budget({ amount: "1.5", currencyCode: "KWD" })).toEqual({
      amountMinor: 1500,
      currency: "KWD",
    });
    expect(budget({ amount: "100.00", currencyCode: "USD" })).toEqual({
      amountMinor: 10_000,
      currency: "USD",
    });
  });

  it("says XXX, never USD, for a budget that names no currency", () => {
    expect(budget({ amount: "100" })).toEqual({ amountMinor: 10_000, currency: "XXX" });
  });
});
