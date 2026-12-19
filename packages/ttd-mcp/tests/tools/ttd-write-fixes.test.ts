// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ ttdService: {} as any }));
vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => mocks,
}));

import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { getEntityLogic } from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import { validateEntityLogic } from "../../src/mcp-server/tools/definitions/validate-entity.tool.js";
import { buildDuplicateCreateBody } from "../../src/services/ttd/ttd-service.js";

const context = { requestId: "req-1" } as any;

// TTD's ad group payload: its own ID and its campaign's, no AdvertiserId.
const adGroup = {
  AdGroupId: "ag_1",
  CampaignId: "camp_1",
  AdGroupName: "Group",
  IsEnabled: false,
  Availability: "Available",
};

const goals = {
  Objective: "Awareness",
  PrimaryChannel: "Video",
  PrimaryGoal: { MaximizeReach: true },
};

beforeEach(() => {
  mocks.ttdService = {
    createEntity: vi.fn().mockResolvedValue(adGroup),
    getEntity: vi.fn(async (type: string) =>
      type === "adGroup" ? adGroup : { CampaignId: "camp_1", AdvertiserId: "adv_1" }
    ),
  };
});

describe("ad group snapshots", () => {
  it("create names the ad group, not its campaign, and the campaign's advertiser", async () => {
    const result = await createEntityLogic(
      {
        entityType: "adGroup",
        advertiserId: "adv_1",
        campaignId: "camp_1",
        data: { AdGroupName: "Group" },
        dry_run: false,
      },
      context
    );
    expect(result.after).toMatchObject({ platformEntityId: "ag_1", accountId: "adv_1" });
  });

  it("read takes accountId from the campaign and leaves the entity as TTD sent it", async () => {
    const result = await getEntityLogic({ entityType: "adGroup", entityId: "ag_1" }, context);
    expect(result.accountId).toBe("adv_1");
    expect(result.entity).not.toHaveProperty("AdvertiserId");
  });

  it("read still succeeds when the campaign cannot be read", async () => {
    mocks.ttdService.getEntity = vi.fn(async (type: string) => {
      if (type === "campaign") throw new Error("403");
      return adGroup;
    });
    const result = await getEntityLogic({ entityType: "adGroup", entityId: "ag_1" }, context);
    expect(result.accountId).toBeNull();
  });
});

describe("create requirements", () => {
  const dryRun = async (entityType: "campaign" | "adGroup", data: Record<string, unknown>) => {
    const result = await createEntityLogic(
      { entityType, advertiserId: "adv_1", campaignId: "camp_1", data, dry_run: true },
      context
    );
    return {
      ok: result.dryRun!.wouldSucceed,
      fields: result.dryRun!.validationErrors.map((e) => e.field),
    };
  };

  it("dry run fails a campaign without reporting columns or with partial goals", async () => {
    const { Objective: _omitted, ...partial } = goals;
    expect(await dryRun("campaign", { CampaignName: "C", ...partial })).toEqual({
      ok: false,
      fields: ["data.CampaignConversionReportingColumns", "data.Objective"],
    });
  });

  it("dry run passes a complete campaign, and one with none of the three goals", async () => {
    const base = { CampaignName: "C", CampaignConversionReportingColumns: [] };
    expect((await dryRun("campaign", { ...base, ...goals })).ok).toBe(true);
    expect((await dryRun("campaign", base)).ok).toBe(true);
  });

  it("dry run fails an ad group without a pacing mode", async () => {
    const data = { AdGroupName: "G", RTBAttributes: { BudgetSettings: {} } };
    expect(await dryRun("adGroup", data)).toEqual({
      ok: false,
      fields: ["data.RTBAttributes.BudgetSettings.PacingMode"],
    });
  });

  it("validate_entity reports each missing field once", async () => {
    const result = await validateEntityLogic(
      { entityType: "campaign", mode: "create", data: { CampaignName: "C" } },
      context
    );
    const fields = result.issues.map((issue) => issue.field);
    expect(fields.filter((f) => f === "CampaignConversionReportingColumns")).toHaveLength(1);
  });

  it("a duplicate keeps Objective, which TTD wants with the channel and goal", () => {
    expect(buildDuplicateCreateBody("campaign", goals)).toEqual(goals);
  });

  it("a duplicate keeps the source's daily budget", () => {
    const DailyBudget = { Amount: 0.03, CurrencyCode: "EUR" };
    expect(buildDuplicateCreateBody("campaign", { ...goals, DailyBudget })).toEqual({
      ...goals,
      DailyBudget,
    });
  });
});
