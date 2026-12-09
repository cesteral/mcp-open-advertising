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
import { getSmartPlusEntityLogic } from "../../src/mcp-server/tools/definitions/get-smart-plus-entity.tool.js";
import { runTiktokUpdateDryRun } from "../../src/mcp-server/tools/utils/dry-run.js";
import { TikTokService } from "../../src/services/tiktok/tiktok-service.js";

const context = { requestId: "r", timestamp: "t", operation: "test" } as never;
const sdk = { sessionId: "s" } as never;

const campaign = {
  campaign_id: "c1",
  campaign_name: "Spring",
  advertiser_id: "adv_1",
  operation_status: "ENABLE",
  budget: 1500,
  budget_mode: "BUDGET_MODE_DAY",
};

function useService(service: Record<string, unknown>) {
  mockResolveSessionServices.mockReturnValue({
    tiktokService: service,
    boundAdvertiserId: "adv_1",
  });
}

const read = (entityType: string) =>
  getEntityLogic(
    { entityType: entityType as never, advertiserId: "adv_1", entityId: "c1" },
    context,
    sdk
  );

describe("tiktok_get_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level, in the advertiser's currency", async () => {
    useService({
      getEntity: vi.fn().mockResolvedValue(campaign),
      getAccountCurrency: vi.fn().mockResolvedValue("JPY"),
    });
    const result = await read("campaign");

    expect(result.entity).toEqual(campaign);
    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.platformEntityId).toBe("c1");
    expect(parsed.status.canonical).toBe("active");
    // JPY has no minor unit: ¥1,500 is 1500, not 150000.
    expect(parsed.budget.daily).toEqual({ amountMinor: 1500, currency: "JPY" });
  });

  it("an ad group read as live: account, SEK daily budget, schedule and campaign parent", async () => {
    // Shape of a live v1.3 adgroup/get/ answer, with the fields now requested.
    const adGroup = {
      advertiser_id: "7000000000001",
      adgroup_id: "g1",
      adgroup_name: "Group",
      campaign_id: "c1",
      campaign_name: "Spring",
      operation_status: "ENABLE",
      budget_mode: "BUDGET_MODE_DAY",
      budget: 700,
      schedule_type: "SCHEDULE_START_END",
      schedule_start_time: "2026-03-01 08:00:00",
      schedule_end_time: "2026-03-31 20:00:00",
    };
    useService({
      getEntity: vi.fn().mockResolvedValue(adGroup),
      getAccountCurrency: vi.fn().mockResolvedValue("SEK"),
    });
    const parsed = NormalizedEntitySnapshotSchema.parse(await read("adGroup"));
    // Its own name, not the campaign_name the read also carries.
    expect(parsed.displayName).toBe("Group");
    expect(parsed.accountId).toBe("7000000000001");
    expect(parsed.budget.daily).toEqual({ amountMinor: 70_000, currency: "SEK" });
    expect(parsed.schedule).toEqual({
      startAt: "2026-03-01 08:00:00",
      endAt: "2026-03-31 20:00:00",
    });
    expect(parsed.parents).toEqual([{ kind: "campaign", id: "c1", name: "Spring" }]);
  });

  it("reports a deleted ad group as deleted, though operation_status still says DISABLE", async () => {
    // Live adgroup/get/ answer after adgroup/status/update/ with DELETE.
    useService({
      getEntity: vi.fn().mockResolvedValue({
        advertiser_id: "7000000000001",
        adgroup_id: "g1",
        adgroup_name: "Group",
        campaign_id: "c1",
        operation_status: "DISABLE",
        secondary_status: "ADGROUP_STATUS_DELETE",
        budget_mode: "BUDGET_MODE_DAY",
        budget: 400,
      }),
      getAccountCurrency: vi.fn().mockResolvedValue("SEK"),
    });
    const parsed = NormalizedEntitySnapshotSchema.parse(await read("adGroup"));
    expect(parsed.status).toEqual({ canonical: "deleted", platformRaw: "ADGROUP_STATUS_DELETE" });
  });

  it("keeps a paused ad group paused when only its campaign is off", async () => {
    useService({
      getEntity: vi.fn().mockResolvedValue({
        adgroup_id: "g1",
        adgroup_name: "Group",
        operation_status: "DISABLE",
        secondary_status: "ADGROUP_STATUS_CAMPAIGN_DISABLE",
      }),
      getAccountCurrency: vi.fn().mockResolvedValue("SEK"),
    });
    const parsed = NormalizedEntitySnapshotSchema.parse(await read("adGroup"));
    expect(parsed.status).toEqual({ canonical: "paused", platformRaw: "DISABLE" });
  });

  it("names an ad by ad_name, not its ancestors' names", async () => {
    useService({
      getEntity: vi.fn().mockResolvedValue({
        advertiser_id: "7000000000001",
        ad_id: "a1",
        ad_name: "Ad",
        adgroup_id: "g1",
        adgroup_name: "Group",
        campaign_id: "c1",
        campaign_name: "Spring",
        operation_status: "ENABLE",
      }),
    });
    const parsed = NormalizedEntitySnapshotSchema.parse(await read("ad"));
    expect(parsed.displayName).toBe("Ad");
  });

  it("falls back to the session's advertiser when the read names none", async () => {
    useService({
      advertiserId: "7000000000002",
      getEntity: vi.fn().mockResolvedValue({
        campaign_id: "c1",
        operation_status: "DISABLE",
        budget_mode: "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
        budget: 500,
      }),
      getAccountCurrency: vi.fn().mockResolvedValue("SEK"),
    });
    const result = await read("campaign");
    expect(result.accountId).toBe("7000000000002");
    expect(result.budget?.daily).toEqual({ amountMinor: 50_000, currency: "SEK" });
    expect(result).not.toHaveProperty("parents");
  });

  it("says XXX, never USD, when the currency cannot be read", async () => {
    useService({
      getEntity: vi.fn().mockResolvedValue(campaign),
      getAccountCurrency: vi.fn().mockRejectedValue(new Error("403")),
    });
    const result = await read("campaign");
    expect(result.budget?.daily).toEqual({ amountMinor: 150_000, currency: "XXX" });
  });

  it("reads no currency for an ad, which has no budget", async () => {
    const getAccountCurrency = vi.fn();
    useService({
      getEntity: vi.fn().mockResolvedValue({ ad_id: "c1", operation_status: "DISABLE" }),
      getAccountCurrency,
    });
    const result = await read("ad");
    expect(NormalizedEntitySnapshotSchema.parse(result).status.canonical).toBe("paused");
    expect(getAccountCurrency).not.toHaveBeenCalled();
  });

  it("returns only entity + timestamp for a kind outside governance", async () => {
    useService({
      getEntity: vi.fn().mockResolvedValue({ creative_id: "c1" }),
      getAccountCurrency: vi.fn(),
    });
    const result = await read("creative");
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });

  it("predicts a write in the same currency and units it reads", async () => {
    const service = {
      getEntity: vi.fn().mockResolvedValue(campaign),
      getAccountCurrency: vi.fn().mockResolvedValue("KWD"),
    };
    const dryRun = await runTiktokUpdateDryRun(
      { entityType: "campaign", entityId: "c1", data: { budget: 2.5 } },
      service,
      context
    );
    expect(dryRun.expectedPostState?.budget.daily).toEqual({ amountMinor: 2500, currency: "KWD" });
  });
});

describe("tiktok_get_smart_plus_entity as a governance read partner", () => {
  beforeEach(() => mockResolveSessionServices.mockReset());

  it("returns a snapshot at the top level, in the advertiser's currency", async () => {
    const entity = {
      campaign_id: "c1",
      campaign_name: "Smart",
      advertiser_id: "adv_1",
      operation_status: "DISABLE",
      budget: 1500,
      budget_mode: "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
    };
    useService({
      getSmartPlusEntity: vi.fn().mockResolvedValue(entity),
      getAccountCurrency: vi.fn().mockResolvedValue("HUF"),
    });
    const result = await getSmartPlusEntityLogic(
      { entityType: "campaign" as never, advertiserId: "adv_1", entityId: "c1" },
      context,
      sdk
    );

    const parsed = NormalizedEntitySnapshotSchema.parse(result);
    expect(parsed.status.canonical).toBe("paused");
    // HUF is exponent 2 in ISO 4217.
    expect(parsed.budget.daily).toEqual({ amountMinor: 150_000, currency: "HUF" });
  });
});

describe("TikTokService.getAccountCurrency", () => {
  // basis: TikTok official SDK `advertiser_info.yml`: GET /open_api/v1.3/advertiser/info/
  // takes `advertiser_ids` (JSON array) and returns `list[].currency`.
  const service = (get: ReturnType<typeof vi.fn>) =>
    new TikTokService(
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
      { advertiserId: "adv_1", quotaClient: "q", get } as never,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    );

  it("reads the session advertiser's currency once", async () => {
    const get = vi.fn().mockResolvedValue({ list: [{ advertiser_id: "adv_1", currency: "SEK" }] });
    const tiktok = service(get);

    await expect(tiktok.getAccountCurrency()).resolves.toBe("SEK");
    await expect(tiktok.getAccountCurrency()).resolves.toBe("SEK");

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      "/open_api/v1.3/advertiser/info/",
      { advertiser_ids: '["adv_1"]' },
      undefined
    );
  });

  it("fails when the response names no currency", async () => {
    const tiktok = service(vi.fn().mockResolvedValue({ list: [] }));
    await expect(tiktok.getAccountCurrency()).rejects.toThrow(/currency/i);
  });
});
