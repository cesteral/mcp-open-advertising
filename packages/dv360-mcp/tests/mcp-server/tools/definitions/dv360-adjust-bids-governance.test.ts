import { RateLimiter } from "@cesteral/shared";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices, mockEnsureRequiredFieldValue, mockElicit } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
  mockEnsureRequiredFieldValue: vi.fn(),
  mockElicit: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

vi.mock("../../../../src/mcp-server/tools/utils/elicitation.js", () => ({
  ensureRequiredFieldValue: mockEnsureRequiredFieldValue,
}));

vi.mock("../../../../src/mcp-server/tools/utils/entity-examples.js", () => ({
  getEntityExamplesByCategory: vi.fn().mockReturnValue([]),
  getEntityTypesWithExamples: vi.fn().mockReturnValue([]),
  getEntityExamples: vi.fn().mockReturnValue([]),
  findMatchingExample: vi.fn().mockReturnValue(null),
}));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, elicitBidChangeConfirmation: mockElicit };
});

import {
  adjustLineItemBidsLogic,
  adjustLineItemBidsResponseFormatter,
  AdjustLineItemBidsOutputSchema,
} from "../../../../src/mcp-server/tools/definitions/adjust-line-item-bids.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

// An unconfigured limiter never constrains a batch: these tests are not about
// bulk capacity (see dv360-bulk-capacity.test.ts), so the pre-check always passes.
const unlimitedBulkCapacityChecks = (
  toolName: string,
  advertiserIds: ReadonlyArray<string | undefined>,
  costPerItem: readonly number[]
) => [
  {
    rateLimiter: new RateLimiter(),
    toolName,
    itemCount: advertiserIds.length,
    buckets: [{ key: "dv360:test", costPerItem }],
  },
];

describe("dv360_adjust_line_item_bids governance contract (effect class)", () => {
  let svc: {
    getEntity: ReturnType<typeof vi.fn>;
    updateEntity: ReturnType<typeof vi.fn>;
    bulkCapacityChecks: typeof unlimitedBulkCapacityChecks;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkCapacityChecks: unlimitedBulkCapacityChecks,
      getEntity: vi.fn().mockResolvedValue({
        displayName: "LI 1",
        bidStrategy: { fixedBid: { bidAmountMicros: 3000000 } },
      }),
      updateEntity: vi.fn().mockResolvedValue({}),
    };
    mockResolveSessionServices.mockReturnValue({ dv360Service: svc });
    mockEnsureRequiredFieldValue.mockImplementation(({ currentValue }: { currentValue?: string }) =>
      Promise.resolve(currentValue)
    );
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no API call or confirmation", async () => {
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [{ advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 }],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "bids_adjusted",
      summary: {
        entity_label: "line_item",
        requested: 1,
        projected: true,
        projected_changes: 1,
        projected_failed: 0,
        applied: 0,
      },
    });
    expect(result.dryRun?.validationSource).toBe("symbolic");
    expect(result.dispatchedCapability).toEqual({
      operation: "adjust_bids",
      canonicalEntityKind: null,
    });
    expect(() => AdjustLineItemBidsOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run reads the current bid and projects previous -> new per line item", async () => {
    svc.getEntity.mockResolvedValue({
      displayName: "LI 1",
      campaignId: "c-1",
      insertionOrderId: "io-1",
      bidStrategy: { fixedBid: { bidAmountMicros: "3000000" } },
    });
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [{ advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 }],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(svc.getEntity).toHaveBeenCalledWith(
      "lineItem",
      { advertiserId: "adv-1", lineItemId: "li-1" },
      ctx
    );
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(result.successful).toEqual([
      {
        advertiserId: "adv-1",
        lineItemId: "li-1",
        lineItemName: "LI 1",
        campaignId: "c-1",
        insertionOrderId: "io-1",
        previousBidMicros: 3000000,
        newBidMicros: 5000000,
        projected: true,
      },
    ]);
    expect(result.projectedRows).toEqual([
      {
        index: 0,
        entityId: "li-1",
        projected: true,
        changed: [
          { field: "bidStrategy.fixedBid.bidAmountMicros", previous: "3000000", new: "5000000" },
        ],
      },
    ]);
    expect(result.totalRequested).toBe(1);
    expect(() => AdjustLineItemBidsOutputSchema.parse(result)).not.toThrow();
  });

  it("dry_run fails a line item the real call would refuse (not a fixed bid, or unreadable)", async () => {
    svc.getEntity
      .mockResolvedValueOnce({ bidStrategy: { maximizeSpendAutoBid: {} } })
      .mockRejectedValueOnce(new Error("not found"));
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [
          { advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 },
          { advertiserId: "adv-1", lineItemId: "li-2", newBidMicros: 5000000 },
        ],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.map((e) => e.field)).toEqual([
      "adjustments.0.lineItemId",
      "adjustments.1.lineItemId",
    ]);
    expect(result.successful).toEqual([]);
    expect(result.failed.map((f) => f.lineItemId)).toEqual(["li-1", "li-2"]);
  });

  it("dry_run flags a row with a missing or empty line item id as failed, never skips it", async () => {
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [
          { advertiserId: "adv-1", newBidMicros: 5000000 },
          { advertiserId: "adv-1", lineItemId: "  ", newBidMicros: 5000000 },
          { lineItemId: "li-3", newBidMicros: 5000000 },
        ],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(svc.getEntity).not.toHaveBeenCalled();
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.map((e) => e.field)).toEqual([
      "adjustments.0.lineItemId",
      "adjustments.1.lineItemId",
      "adjustments.2.advertiserId",
    ]);
    expect(result.failed).toHaveLength(3);
    expect(result.failureCount).toBe(3);
    expect(result.successful).toEqual([]);
    expect(() => AdjustLineItemBidsOutputSchema.parse(result)).not.toThrow();
  });

  it("dry_run does not report wouldSucceed when only some rows are valid", async () => {
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [
          { advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 },
          { advertiserId: "adv-1", newBidMicros: 5000000 },
        ],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.successful).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
  });

  it("dry_run labels the projection as a projection and counts failed rows", async () => {
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [
          { advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 },
          { advertiserId: "adv-1", newBidMicros: 5000000 },
        ],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.expectedEffect?.summary).toMatchObject({
      projected: true,
      projected_changes: 1,
      projected_failed: 1,
      applied: 0,
    });
  });

  it("execute returns the effect identity + null-kind capability", async () => {
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [{ advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 }],
      } as any,
      ctx,
      sdk
    );
    expect(svc.updateEntity).toHaveBeenCalledOnce();
    expect(result.effect).toEqual({
      effectKind: "bids_adjusted",
      summary: { entity_label: "line_item", requested: 1, succeeded: 1, failed: 0 },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => AdjustLineItemBidsOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await adjustLineItemBidsLogic(
      {
        adjustments: [{ advertiserId: "adv-1", lineItemId: "li-1", newBidMicros: 5000000 }],
      } as any,
      ctx,
      sdk
    );
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = adjustLineItemBidsResponseFormatter({
      confirmed: true,
      successful: [],
      failed: [],
      results: [],
      totalRequested: 1,
      successCount: 0,
      failureCount: 0,
      timestamp: "2026-06-02T00:00:00.000Z",
      dispatchedCapability: { operation: "adjust_bids", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "bids_adjusted",
          summary: { entity_label: "line_item", requested: 1 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: adjusting bids on 1 line item(s) would succeed");
    expect(content[0].text).not.toContain("Batch bid adjustment completed");
  });
});
