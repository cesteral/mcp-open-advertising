import { describe, it, expect } from "vitest";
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
