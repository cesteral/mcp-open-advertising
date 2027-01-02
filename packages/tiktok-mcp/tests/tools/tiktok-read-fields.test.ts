import { describe, it, expect } from "vitest";
import { buildSmartPlusSnapshot } from "../../src/mcp-server/tools/utils/smart-plus-snapshot.js";
import { getEntityConfig } from "../../src/mcp-server/tools/utils/entity-mapping.js";
import {
  buildTiktokSnapshot,
  snapshotFromTiktokEntity,
} from "../../src/mcp-server/tools/utils/capture-snapshot.js";

// Live finding: campaign/get/, adgroup/get/ and ad/get/ answer code 40002
// ("fields.2 ... error is status") for `status`. The accepted fields are
// operation_status and secondary_status, and create_time (not created_time).
describe("default read fields", () => {
  for (const type of ["campaign", "adGroup", "ad"] as const) {
    it(`${type} asks for operation_status and secondary_status, never status`, () => {
      const fields = getEntityConfig(type).defaultFields;
      expect(fields).toContain("operation_status");
      expect(fields).toContain("secondary_status");
      expect(fields).not.toContain("status");
      expect(fields).not.toContain("created_time");
    });
  }
});

describe("snapshot status comes from operation_status", () => {
  const status = (raw: unknown) =>
    buildTiktokSnapshot("campaign", "1", { operation_status: raw }, {}, "USD")!.status;

  it("maps ENABLE / DISABLE / DELETE, and anything else to unknown", () => {
    expect(status("ENABLE")).toEqual({ canonical: "active", platformRaw: "ENABLE" });
    expect(status("DISABLE")).toEqual({ canonical: "paused", platformRaw: "DISABLE" });
    expect(status("DELETE")).toEqual({ canonical: "deleted", platformRaw: "DELETE" });
    expect(status(undefined)).toEqual({ canonical: "unknown", platformRaw: "" });
  });

  it("ignores secondary_status and a legacy status field", () => {
    const snap = buildTiktokSnapshot(
      "adGroup",
      "1",
      { secondary_status: "ADGROUP_STATUS_DELIVERY_OK", status: "ADGROUP_STATUS_ENABLE" },
      {},
      "USD"
    )!;
    expect(snap.status.canonical).toBe("unknown");
  });

  it("a status patch overlays the read value (a pause dry-run predicts paused)", () => {
    const snap = buildTiktokSnapshot(
      "campaign",
      "1",
      { operation_status: "ENABLE" },
      { operation_status: "DISABLE" },
      "USD"
    )!;
    expect(snap.status.canonical).toBe("paused");
  });

  it("an entity in hand with only operation_status still yields a snapshot", () => {
    expect(
      snapshotFromTiktokEntity("ad", "1", { operation_status: "ENABLE" }, "USD")
    ).toBeDefined();
    expect(
      snapshotFromTiktokEntity("ad", "1", { status: "AD_STATUS_ENABLE" }, "USD")
    ).toBeUndefined();
  });
});

// Live finding (TikTok v1.3): accountId, schedule and parents were null/absent
// because the reads never asked for the fields the snapshot reads.
describe("default read fields feed the snapshot", () => {
  it("every kind asks for advertiser_id", () => {
    for (const type of ["campaign", "adGroup", "ad"] as const) {
      expect(getEntityConfig(type).defaultFields).toContain("advertiser_id");
    }
  });

  it("an ad group asks for its bid, which tiktok_adjust_bids reads as previousBid", () => {
    // Live finding: adjust_bids reported no previousBid because the read never asked for it.
    expect(getEntityConfig("adGroup").defaultFields).toEqual(
      expect.arrayContaining(["bid_type", "bid_price"])
    );
  });

  it("an ad group asks for its schedule and campaign", () => {
    const fields = getEntityConfig("adGroup").defaultFields;
    expect(fields).toEqual(
      expect.arrayContaining([
        "schedule_start_time",
        "schedule_end_time",
        "campaign_id",
        "campaign_name",
      ])
    );
  });

  it("an ad asks for its campaign", () => {
    const fields = getEntityConfig("ad").defaultFields;
    expect(fields).toEqual(expect.arrayContaining(["campaign_id", "campaign_name"]));
  });
});

// basis: the response fields of TikTok's "Get campaigns", "Get ad groups" and "Get ads" v1.3 pages
// (https://business-api.tiktok.com/portal/docs/get-ad-groups/v1.3 and its siblings).
describe("default read fields say what a launch would deliver", () => {
  it("a campaign asks who owns the budget and how it is automated", () => {
    expect(getEntityConfig("campaign").defaultFields).toEqual(
      expect.arrayContaining([
        "budget_optimize_on",
        "campaign_automation_type",
        "sales_destination",
      ])
    );
  });

  it("an ad group asks for its places, placements, frequency and conversion event", () => {
    expect(getEntityConfig("adGroup").defaultFields).toEqual(
      expect.arrayContaining([
        "location_ids",
        "zipcode_ids",
        "placement_type",
        "placements",
        "frequency",
        "frequency_schedule",
        "optimization_goal",
        "optimization_event",
      ])
    );
  });

  it("an ad asks for its creative and where it leads", () => {
    expect(getEntityConfig("ad").defaultFields).toEqual(
      expect.arrayContaining(["video_id", "image_ids", "tiktok_item_id", "landing_page_url"])
    );
  });

  it("names no field twice", () => {
    for (const type of ["campaign", "adGroup", "ad"] as const) {
      const fields = getEntityConfig(type).defaultFields;
      expect(new Set(fields).size).toBe(fields.length);
    }
  });
});

describe("snapshot account, budget mode, schedule and parents", () => {
  const campaign = {
    campaign_id: "c1",
    campaign_name: "Spring",
    operation_status: "DISABLE",
    budget_mode: "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
    budget: 500,
  };

  it("a dynamic daily budget is a daily budget, in the currency's minor units", () => {
    const snap = buildTiktokSnapshot("campaign", "c1", campaign, {}, "SEK")!;
    expect(snap.budget).toEqual({
      daily: { amountMinor: 50_000, currency: "SEK" },
      lifetime: null,
    });
  });

  it("an infinite budget is neither daily nor lifetime", () => {
    const snap = buildTiktokSnapshot(
      "adGroup",
      "g1",
      { budget_mode: "BUDGET_MODE_INFINITE", budget: 0 },
      {},
      "SEK"
    )!;
    expect(snap.budget).toEqual({ daily: null, lifetime: null });
  });

  it("the legacy and Smart+ builders agree on every budget mode", () => {
    for (const mode of [
      "BUDGET_MODE_DAY",
      "BUDGET_MODE_TOTAL",
      "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
      "BUDGET_MODE_INFINITE",
    ]) {
      const entity = { budget_mode: mode, budget: 700 };
      expect(buildSmartPlusSnapshot("adGroup", "g1", entity, {}, "SEK")!.budget).toEqual(
        buildTiktokSnapshot("adGroup", "g1", entity, {}, "SEK")!.budget
      );
    }
  });

  it("accountId: the entity's own id, a numeric id stringified, else the session's, else null", () => {
    const id = (entity: Record<string, unknown>, fallback?: string) =>
      buildTiktokSnapshot("campaign", "c1", entity, {}, "SEK", fallback)!.accountId;
    expect(id({ advertiser_id: "111" }, "222")).toBe("111");
    expect(id({ advertiser_id: 111 }, "222")).toBe("111");
    expect(id({}, "222")).toBe("222");
    expect(id({})).toBeNull();
  });

  it("schedule passes TikTok's 'YYYY-MM-DD HH:MM:SS' through; a campaign has none", () => {
    const group = buildTiktokSnapshot(
      "adGroup",
      "g1",
      { schedule_start_time: "2026-01-01 00:00:00", schedule_end_time: "2026-02-01 12:30:00" },
      {},
      "SEK"
    )!;
    expect(group.schedule).toEqual({
      startAt: "2026-01-01 00:00:00",
      endAt: "2026-02-01 12:30:00",
    });
    expect(buildTiktokSnapshot("campaign", "c1", campaign, {}, "SEK")!.schedule).toEqual({
      startAt: null,
      endAt: null,
    });
  });

  it("an ad group and an ad name their campaign; a campaign names none", () => {
    expect(buildTiktokSnapshot("campaign", "c1", campaign, {}, "SEK")).not.toHaveProperty(
      "parents"
    );
    expect(
      buildTiktokSnapshot(
        "adGroup",
        "g1",
        { adgroup_name: "G", campaign_id: "c1", campaign_name: "Spring" },
        {},
        "SEK"
      )!.parents
    ).toEqual([{ kind: "campaign", id: "c1", name: "Spring" }]);
    expect(
      buildTiktokSnapshot("ad", "a1", { ad_name: "A", campaign_id: 987 }, {}, "SEK")!.parents
    ).toEqual([{ kind: "campaign", id: "987" }]);
  });

  it("parents are omitted, never empty, when the read names no campaign", () => {
    for (const type of ["adGroup", "ad"] as const) {
      const snap = buildTiktokSnapshot(type, "x", { operation_status: "ENABLE" }, {}, "SEK")!;
      expect(snap).not.toHaveProperty("parents");
    }
    const smart = buildSmartPlusSnapshot("adGroup", "g1", { campaign_id: "c1" }, {}, "SEK")!;
    expect(smart.parents).toEqual([{ kind: "campaign", id: "c1" }]);
  });
});
