// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Every snapshot a write tool emits names the session's ad account: a Microsoft
 * Ads entity carries no `AccountId` of its own (governance-layer #4742).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";

const context = { requestId: "r" } as never;
const sdk = { sessionId: "s" } as never;

const campaign = { Id: 55, Name: "Spring", Status: "Active", DailyBudget: 50 };

const getEntity = vi.fn();

beforeEach(() => {
  getEntity.mockReset().mockResolvedValue({ entities: [campaign] });
  mockResolveSessionServices.mockReturnValue({
    boundAccountId: "9",
    msadsService: {
      getEntity,
      getAccountId: () => "9",
      getAccountCurrency: async () => "SEK",
      createEntity: vi.fn().mockResolvedValue({ CampaignIds: [111], PartialErrors: [] }),
      updateEntity: vi.fn().mockResolvedValue({ PartialErrors: [] }),
      duplicateEntity: vi.fn().mockResolvedValue({
        result: { CampaignIds: [555], PartialErrors: [] },
        item: { Name: "Copy", Status: "Paused" },
      }),
    },
  });
});

const update = (dry_run?: boolean) =>
  updateEntityLogic(
    {
      entityType: "campaign",
      entityId: "55",
      accountId: "9",
      data: { Status: "Paused" },
      dry_run,
    } as never,
    context,
    sdk
  );

const create = (dry_run?: boolean) =>
  createEntityLogic(
    {
      entityType: "campaign",
      accountId: "9",
      data: { Campaigns: [{ Name: "New", Status: "Paused" }] },
      dry_run,
    } as never,
    context,
    sdk
  );

const duplicate = (dry_run?: boolean) =>
  duplicateEntityLogic(
    { entityType: "campaign", accountId: "9", entityId: "55", dry_run } as never,
    context,
    sdk
  );

describe("the account on a write tool's snapshots", () => {
  it.each([
    ["update", update],
    ["create", create],
    ["duplicate", duplicate],
  ])("is on the %s dry run's expected state", async (_name, call) => {
    const result = await call(true);
    expect(result.dryRun?.expectedPostState?.accountId).toBe("9");
  });

  it("is on a real update's before and after", async () => {
    const result = await update();
    expect(result.before?.accountId).toBe("9");
    expect(result.after?.accountId).toBe("9");
  });

  it("is on a real update's after when the re-read fails", async () => {
    getEntity
      .mockResolvedValueOnce({ entities: [campaign] })
      .mockRejectedValue(new Error("read failed"));
    const result = await update();
    expect(result.after?.accountId).toBe("9");
  });

  it.each([
    ["create", create],
    ["duplicate", duplicate],
  ])("is on a real %s's after", async (_name, call) => {
    const result = await call();
    expect(result.after?.accountId).toBe("9");
  });
});
