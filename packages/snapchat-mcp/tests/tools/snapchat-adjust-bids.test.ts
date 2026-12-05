import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

const { mockElicit } = vi.hoisted(() => ({ mockElicit: vi.fn() }));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, elicitBidChangeConfirmation: mockElicit };
});

import {
  adjustBidsLogic,
  adjustBidsResponseFormatter,
  adjustBidsTool,
  AdjustBidsOutputSchema,
} from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

describe("snapchat_adjust_bids governance contract (effect class)", () => {
  let svc: { adjustBids: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      adjustBids: vi.fn().mockResolvedValue({
        results: [{ adGroupId: "ag-1", success: true, previousBid: 1, newBid: 1.5 }],
      }),
    };
    mockResolveSessionServices.mockReturnValue({ snapchatService: svc, boundAdAccountId: "1" });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no API call or confirmation", async () => {
    const result = await adjustBidsLogic(
      {
        adAccountId: "1",
        adjustments: [{ adGroupId: "ag-1", bidPrice: 1.5 }],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.adjustBids).not.toHaveBeenCalled();
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "bids_adjusted",
      summary: { entity_label: "ad_squad", requested: 1 },
    });
    expect(result.dryRun?.validationSource).toBe("symbolic");
    expect(result.dispatchedCapability).toEqual({
      operation: "adjust_bids",
      canonicalEntityKind: null,
    });
    expect(() => AdjustBidsOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("execute returns the effect identity + null-kind capability", async () => {
    const result = await adjustBidsLogic(
      { adAccountId: "1", adjustments: [{ adGroupId: "ag-1", bidPrice: 1.5 }] } as any,
      ctx,
      sdk
    );
    expect(svc.adjustBids).toHaveBeenCalledOnce();
    expect(result.effect).toEqual({
      effectKind: "bids_adjusted",
      summary: { entity_label: "ad_squad", requested: 1, succeeded: 1, failed: 0 },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => AdjustBidsOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await adjustBidsLogic(
      { adAccountId: "1", adjustments: [{ adGroupId: "ag-1", bidPrice: 1.5 }] } as any,
      ctx,
      sdk
    );
    expect(svc.adjustBids).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = adjustBidsResponseFormatter({
      confirmed: true,
      totalRequested: 1,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: "2026-06-02T00:00:00.000Z",
      dispatchedCapability: { operation: "adjust_bids", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "bids_adjusted",
          summary: { entity_label: "ad_squad", requested: 1 },
        },
      },
    } as any);
    expect(content[0].text).toContain(
      "Preview complete. No changes were sent.\nPreviewed: adjusting bids on 1 ad squad(s)."
    );
    expect(content[0].text).toContain("Outcome: would succeed.");
    expect(content[0].text).not.toContain("succeeded,");
  });
});

// The service reads and writes `bid_micro` (snapchat-service.ts adjustBids);
// the description used to say "bid_price", TikTok's field name (snapchat #19).
describe("snapchat_adjust_bids description", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveSessionServices.mockReturnValue({
      snapchatService: {
        adjustBids: vi.fn().mockResolvedValue({
          results: [{ adGroupId: "ag-1", success: true, previousBid: 1, newBid: 1.5 }],
        }),
      },
      boundAdAccountId: "1",
    });
    mockElicit.mockResolvedValue(true);
  });

  it("names the field the tool writes, not TikTok's bid_price", () => {
    expect(adjustBidsTool.description).not.toContain("bid_price");
    expect(adjustBidsTool.description).toContain("bid_micro");
    expect(adjustBidsTool.description).toContain("bid_strategy");
  });

  it("asks for confirmation with the bid_micro wording", async () => {
    await adjustBidsLogic(
      { adAccountId: "1", adjustments: [{ adGroupId: "ag-1", bidPrice: 1.5 }], dry_run: false },
      ctx,
      sdk
    );
    expect(mockElicit).toHaveBeenCalledWith(
      expect.objectContaining({ summary: "Applying bid_micro changes." })
    );
  });
});
