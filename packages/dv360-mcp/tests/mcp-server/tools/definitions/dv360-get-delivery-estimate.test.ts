import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  getDeliveryEstimateLogic,
  getDeliveryEstimateTool,
  GetDeliveryEstimateInputSchema,
} from "../../../../src/mcp-server/tools/definitions/get-delivery-estimate.tool.js";

describe("dv360_get_delivery_estimate", () => {
  let getDeliveryEstimate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getDeliveryEstimate = vi.fn().mockResolvedValue({ lineItem: {}, source: "lineItem" });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { getDeliveryEstimate } });
  });

  // `lineItems:generateDefault` is absent from DV360 v2/v3/v4 Discovery, so
  // the advertiser-only mode that called it is gone: a line item is required.
  it("requires lineItemId", () => {
    expect(GetDeliveryEstimateInputSchema.safeParse({ advertiserId: "1" }).success).toBe(false);
    expect(
      GetDeliveryEstimateInputSchema.safeParse({ advertiserId: "1", lineItemId: "li-1" }).success
    ).toBe(true);
  });

  it("no longer advertises generateDefault or an advertiser-only example", () => {
    expect(getDeliveryEstimateTool.description).not.toMatch(/generateDefault/);
    for (const ex of getDeliveryEstimateTool.inputExamples) {
      expect(ex.input).toHaveProperty("lineItemId");
    }
  });

  it("reads the line item through the service", async () => {
    const result = await getDeliveryEstimateLogic(
      { advertiserId: "1", lineItemId: "li-1" },
      { requestId: "r" } as any,
      { sessionId: "s" } as any
    );
    expect(getDeliveryEstimate).toHaveBeenCalledWith("1", "li-1", { requestId: "r" });
    expect(result.estimate.source).toBe("lineItem");
  });

  const run = () =>
    getDeliveryEstimateLogic(
      { advertiserId: "1", lineItemId: "li-1" },
      { requestId: "r" } as any,
      { sessionId: "s" } as any
    );

  it("returns the campaign and insertion order the line item names as parents", async () => {
    getDeliveryEstimate.mockResolvedValue({
      lineItem: { name: "x", campaignId: "111", insertionOrderId: "222" },
      source: "lineItem",
    });
    const result = await run();
    expect(result.parents).toEqual([
      { kind: "campaign", id: "111" },
      { kind: "insertion_order", id: "222" },
    ]);
  });

  it("keeps only the ancestor the line item names", async () => {
    getDeliveryEstimate.mockResolvedValue({ lineItem: { insertionOrderId: "222" } });
    expect((await run()).parents).toEqual([{ kind: "insertion_order", id: "222" }]);
  });

  it("has no parents key when the line item names neither ancestor", async () => {
    getDeliveryEstimate.mockResolvedValue({ lineItem: { name: "x", campaignId: "" } });
    expect("parents" in (await run())).toBe(false);
  });
});

describe("dv360_get_delivery_estimate output bound", () => {
  // basis: DV360 API v4 `lineItems.bulkListAssignedTargetingOptions` response:
  // `lineItemAssignedTargetingOptions[]` of `{ lineItemId, assignedTargetingOption }`, each
  // option carrying its `targetingType`. Live 2026-12-10: 147 options made a 63 KB result.
  const option = (type: string, id: string) => ({
    lineItemId: "li-1",
    assignedTargetingOption: {
      name: `advertisers/1/lineItems/li-1/targetingTypes/${type}/assignedTargetingOptions/${id}`,
      assignedTargetingOptionId: id,
      targetingType: type,
      inheritance: "NOT_INHERITED",
      geoRegionDetails: { displayName: `Region ${id}`, negative: true },
    },
  });

  it("summarises assigned targeting per type instead of inlining every option", async () => {
    const many = [
      ...Array.from({ length: 140 }, (_, i) => option("TARGETING_TYPE_GEO_REGION", String(i))),
      option("TARGETING_TYPE_ENVIRONMENT", "508010"),
    ];
    const getDeliveryEstimate = vi.fn().mockResolvedValue({
      lineItem: { campaignId: "111", displayName: "LI" },
      assignedTargetingOptions: { lineItemAssignedTargetingOptions: many },
      source: "lineItem",
    });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { getDeliveryEstimate } });

    const result = await getDeliveryEstimateLogic(
      { advertiserId: "1", lineItemId: "li-1" },
      { requestId: "r" } as any,
      { sessionId: "s" } as any
    );

    const summary = result.estimate.assignedTargetingOptions as any;
    expect(summary.totalCount).toBe(141);
    expect(summary.hasMore).toBe(false);
    expect(summary.byTargetingType.TARGETING_TYPE_GEO_REGION.count).toBe(140);
    expect(summary.byTargetingType.TARGETING_TYPE_GEO_REGION.sample).toHaveLength(3);
    expect(summary.byTargetingType.TARGETING_TYPE_ENVIRONMENT.count).toBe(1);
    expect(result.estimate.lineItem).toEqual({ campaignId: "111", displayName: "LI" });
    expect(JSON.stringify(result).length).toBeLessThan(8000);
  });

  it("flags a truncated listing when the API returned a nextPageToken", async () => {
    const getDeliveryEstimate = vi.fn().mockResolvedValue({
      lineItem: {},
      assignedTargetingOptions: {
        lineItemAssignedTargetingOptions: [option("TARGETING_TYPE_GEO_REGION", "1")],
        nextPageToken: "more",
      },
    });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { getDeliveryEstimate } });
    const result = await getDeliveryEstimateLogic(
      { advertiserId: "1", lineItemId: "li-1" },
      { requestId: "r" } as any,
      { sessionId: "s" } as any
    );
    expect((result.estimate.assignedTargetingOptions as any).hasMore).toBe(true);
  });

  it("tolerates an empty targeting response", async () => {
    const getDeliveryEstimate = vi
      .fn()
      .mockResolvedValue({ lineItem: {}, assignedTargetingOptions: {} });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { getDeliveryEstimate } });
    const result = await getDeliveryEstimateLogic(
      { advertiserId: "1", lineItemId: "li-1" },
      { requestId: "r" } as any,
      { sessionId: "s" } as any
    );
    expect((result.estimate.assignedTargetingOptions as any).totalCount).toBe(0);
  });
});
