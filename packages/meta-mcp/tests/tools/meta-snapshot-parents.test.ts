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

// basis: Graph API Ad Set returns `campaign_id` ("the ID of the ad campaign this ad
// set belongs to"), but only when the field is requested.
const adSet = {
  id: "120000000001",
  name: "Spring ad set",
  status: "ACTIVE",
  campaign_id: "120000000000",
  daily_budget: "5000",
};

describe("Meta snapshot schedule end", () => {
  // basis: live Graph v26.0 read of a campaign created with no start_time.
  it("reports an epoch start_time as unset", () => {
    const snapshot = buildMetaSnapshot(
      "campaign",
      "120000000000",
      { status: "PAUSED", start_time: "1970-01-01T00:59:59+0100" },
      {},
      "EUR"
    );
    expect(snapshot?.schedule).toEqual({ startAt: null, endAt: null });
  });

  // basis: Graph API Campaign carries `stop_time` (no `end_time`); Ad Set carries
  // `end_time`. A live read of a campaign returned only `stop_time`, and the
  // snapshot's schedule.endAt came back null.
  it("reads a campaign's end from stop_time", () => {
    const snapshot = buildMetaSnapshot(
      "campaign",
      "120000000000",
      {
        id: "120000000000",
        status: "ACTIVE",
        start_time: "2026-11-23T00:00:00+0100",
        stop_time: "2027-01-03T23:00:00+0100",
      },
      {},
      "SEK"
    );
    expect(snapshot?.schedule).toEqual({
      startAt: "2026-11-23T00:00:00+0100",
      endAt: "2027-01-03T23:00:00+0100",
    });
  });

  it("reads an ad set's end from end_time", () => {
    const snapshot = buildMetaSnapshot(
      "adSet",
      "120000000001",
      { id: "120000000001", status: "ACTIVE", end_time: "2027-01-03T23:00:00+0100" },
      {},
      "SEK"
    );
    expect(snapshot?.schedule.endAt).toBe("2027-01-03T23:00:00+0100");
  });

  it("leaves endAt null when a campaign has no stop_time", () => {
    const snapshot = buildMetaSnapshot(
      "campaign",
      "120000000000",
      { id: "120000000000", status: "ACTIVE" },
      {},
      "SEK"
    );
    expect(snapshot?.schedule.endAt).toBeNull();
  });

  it("applies a stop_time patch to a campaign's end", () => {
    const snapshot = buildMetaSnapshot(
      "campaign",
      "120000000000",
      { id: "120000000000", status: "ACTIVE", stop_time: "2027-01-03T23:00:00+0100" },
      { stop_time: "2027-02-01T23:00:00+0100" },
      "SEK"
    );
    expect(snapshot?.schedule.endAt).toBe("2027-02-01T23:00:00+0100");
  });
});

describe("Meta snapshot parents", () => {
  it("names the campaign of an ad set", () => {
    const snapshot = buildMetaSnapshot("adSet", "120000000001", adSet, {});
    expect(snapshot?.parents).toEqual([{ kind: "campaign", id: "120000000000" }]);
  });

  it("omits `parents` (not an empty list) when the read-back did not carry campaign_id", () => {
    const { campaign_id: _omit, ...row } = adSet;
    const snapshot = buildMetaSnapshot("adSet", "120000000001", row, {});
    expect(snapshot).not.toBeNull();
    expect("parents" in (snapshot as object)).toBe(false);
  });

  it("gives a campaign no parents", () => {
    const campaign = buildMetaSnapshot(
      "campaign",
      "120000000000",
      { id: "120000000000", name: "Spring", status: "ACTIVE" },
      {}
    );
    expect("parents" in (campaign as object)).toBe(false);
  });

  it("names the campaign of an ad, before and after a change", () => {
    const ad = { id: "9", name: "Ad", status: "ACTIVE", campaign_id: "120000000000" };
    for (const patch of [{}, { status: "PAUSED" }]) {
      expect(buildMetaSnapshot("ad", "9", ad, patch)?.parents).toEqual([
        { kind: "campaign", id: "120000000000" },
      ]);
    }
  });

  it("takes an ad's campaign from the read-back only, because Meta places an ad by its ad set", () => {
    const named = { name: "New", adset_id: "120000000001", campaign_id: "120000000000" };
    expect("parents" in (buildMetaSnapshot("ad", "", {}, named) as object)).toBe(false);
  });

  it("takes the campaign from a create payload (a dry-run create has no read-back)", () => {
    const snapshot = buildMetaSnapshot("adSet", "", {}, { name: "New", campaign_id: 120000000000 });
    expect(snapshot?.parents).toEqual([{ kind: "campaign", id: "120000000000" }]);
  });

  it("requests campaign_id when the governance read partner reads an ad set or an ad with default fields", () => {
    expect(getEntityConfig("adSet").defaultFields).toContain("campaign_id");
    expect(getEntityConfig("ad").defaultFields).toContain("campaign_id");
  });
});

describe("meta_get_entity as a governance read partner", () => {
  beforeEach(() => {
    mockResolveSessionServices.mockReset();
  });

  const call = (entityType: string, entityId: string) =>
    getEntityLogic(
      { entityType: entityType as never, entityId },
      { requestId: "r", timestamp: "t", operation: "test" } as never,
      { sessionId: "s" } as never
    );

  it("returns a snapshot at the top level, with parents, that the contract schema accepts", async () => {
    mockResolveSessionServices.mockReturnValue({
      metaService: { getEntity: vi.fn().mockResolvedValue(adSet) },
    });
    const result = await call("adSet", "120000000001");

    expect(result.entity).toEqual(adSet);
    expect(result.parents).toEqual([{ kind: "campaign", id: "120000000000" }]);
    expect(NormalizedEntitySnapshotSchema.safeParse(result).success).toBe(true);
  });

  it("returns only entity + timestamp for an entity kind outside governance", async () => {
    mockResolveSessionServices.mockReturnValue({
      metaService: { getEntity: vi.fn().mockResolvedValue({ id: "1", name: "Creative" }) },
    });
    const result = await call("adCreative", "1");
    expect(Object.keys(result).sort()).toEqual(["entity", "timestamp"]);
  });
});
