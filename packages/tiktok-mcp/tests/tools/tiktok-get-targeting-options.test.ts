import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  getTargetingOptionsLogic,
  GetTargetingOptionsInputSchema,
  getTargetingOptionsResponseFormatter,
} from "../../src/mcp-server/tools/definitions/get-targeting-options.tool.js";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

// Shapes follow the live answer's top-level keys (`region_info`, `region_list`); entry fields are fakes.
const regionInfo = Array.from({ length: 250 }, (_, i) => ({
  location_id: `loc-${i}`,
  name: i % 5 === 0 ? `Fakeville ${i}` : `Place ${i}`,
  level: i % 2 === 0 ? "CITY" : "PROVINCE_STATE",
  region_code: i < 100 ? "SE" : "US",
}));

describe("tiktok_get_targeting_options bounding", () => {
  const getTargetingOptions = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveSessionServices.mockReturnValue({
      tiktokService: { getTargetingOptions },
      boundAdvertiserId: "adv-1",
    });
    getTargetingOptions.mockResolvedValue({
      region_info: regionInfo,
      region_list: [{ id: "x" }],
      note: "kept",
    });
  });

  const listOf = (out: { lists: { list: string }[] }, key: string) =>
    out.lists.find((l) => l.list === key);

  const run = (extra: Record<string, unknown> = {}) =>
    getTargetingOptionsLogic(
      GetTargetingOptionsInputSchema.parse({
        advertiserId: "adv-1",
        optionType: "LOCATION",
        ...extra,
      }),
      ctx,
      sdk
    );

  it("returns the first 100 entries by default, with totals and the next offset", async () => {
    const out = await run();
    expect((out.options.region_info as unknown[]).length).toBe(100);
    expect(listOf(out, "region_info")).toEqual({
      list: "region_info",
      total: 250,
      returned: 100,
      nextOffset: 100,
    });
    expect(listOf(out, "region_list")).toEqual({
      list: "region_list",
      total: 1,
      returned: 1,
      nextOffset: null,
    });
    expect(out.options.note).toBe("kept");
    expect(out.truncated).toBe(true);
    expect(out.pagination).toMatchObject({
      nextCursor: "100",
      hasMore: true,
      totalCount: 250,
      nextPageInputKey: "offset",
    });
  });

  it("does not change the upstream request", async () => {
    await run({ query: "fakeville", limit: 5, offset: 3 });
    expect(getTargetingOptions).toHaveBeenCalledWith("LOCATION", {}, ctx);
  });

  it("pages with offset until the end", async () => {
    const out = await run({ offset: 200, limit: 100 });
    expect((out.options.region_info as unknown[]).length).toBe(50);
    expect(listOf(out, "region_info")!.nextOffset).toBeNull();
    expect(out.truncated).toBe(false);
    expect(out.pagination.hasMore).toBe(false);
  });

  it("filters by a case-insensitive name substring before paging", async () => {
    const out = await run({ query: "FAKEVILLE" });
    expect(listOf(out, "region_info")!.total).toBe(50);
    expect((out.options.region_info as any[]).every((e) => e.name.startsWith("Fakeville"))).toBe(
      true
    );
    // region_list has no entry matching, so it is empty.
    expect(listOf(out, "region_list")!.total).toBe(0);
  });

  it("filters LOCATION by regionCodes and levels", async () => {
    const out = await run({ regionCodes: ["se"], levels: ["CITY"], limit: 1000 });
    const rows = out.options.region_info as any[];
    expect(rows.length).toBe(50);
    expect(rows.every((e) => e.region_code === "SE" && e.level === "CITY")).toBe(true);
  });

  it("warns instead of emptying a list whose entries lack the filtered field", async () => {
    getTargetingOptions.mockResolvedValue({ region_info: [{ name: "A" }, { name: "B" }] });
    const out = await run({ regionCodes: ["SE"] });
    expect((out.options.region_info as unknown[]).length).toBe(2);
    expect(out.warnings[0]).toMatch(/region_code/);
  });

  it("caps limit at 1000 and rejects region filters on other option types", () => {
    expect(() =>
      GetTargetingOptionsInputSchema.parse({
        advertiserId: "a",
        optionType: "LOCATION",
        limit: 1001,
      })
    ).toThrow();
    expect(() =>
      GetTargetingOptionsInputSchema.parse({
        advertiserId: "a",
        optionType: "LANGUAGE",
        regionCodes: ["SE"],
      })
    ).toThrow();
  });

  it("bounds every other list-returning option type the same way", async () => {
    getTargetingOptions.mockResolvedValue({
      device_models: Array.from({ length: 300 }, (_, i) => ({ device_model_name: `Phone ${i}` })),
    });
    const out = await getTargetingOptionsLogic(
      GetTargetingOptionsInputSchema.parse({
        advertiserId: "adv-1",
        optionType: "DEVICE_MODEL",
        query: "phone 29",
      }),
      ctx,
      sdk
    );
    expect(listOf(out, "device_models")!.total).toBe(11);
    expect(getTargetingOptionsResponseFormatter(out)[0]!.text).toContain("device_models: 11 of 11");
  });
});
