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

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;

const read = (entityType: string, entity: Record<string, unknown>) => {
  mockResolveSessionServices.mockReturnValue({
    cm360Service: { getEntity: vi.fn().mockResolvedValue(entity) },
  });
  return getEntityLogic(
    { profileId: "1", entityType: entityType as never, entityId: "55" },
    context,
    { sessionId: "s" } as never
  );
};

describe("cm360_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level that the contract schema accepts", async () => {
    const campaign = { id: "55", name: "Spring", accountId: "9", archived: true };
    const result = await read("campaign", campaign);

    expect(result.entity).toEqual(campaign);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("55");
    expect(parsed.accountId).toBe("9");
    expect(parsed.status.canonical).toBe("archived");
    expect(parsed.budget).toEqual({ daily: null, lifetime: null });
  });

  it("names the profile the read ran under, which the entity does not carry", async () => {
    const result = await read("campaign", { id: "55", name: "Spring", accountId: "9" });
    expect(NormalizedEntitySnapshotSchema.parse(result).profileId).toBe("1");
  });

  it("returns only entity + timestamp for a kind outside governance", async () => {
    const result = await read("placement", { id: "55" });
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });
});
