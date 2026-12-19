import { RateLimiter } from "@cesteral/shared";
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
  AdjustBidsOutputSchema,
} from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

// An unconfigured limiter never constrains a batch: these tests are not about
// bulk capacity (see ttd-bulk-capacity.test.ts), so the pre-check always passes.
const unlimitedBulkCapacityCheck = (
  toolName: string,
  itemCount: number,
  costPerItem: readonly number[]
) => ({
  rateLimiter: new RateLimiter(),
  toolName,
  itemCount,
  buckets: [{ key: "ttd:test", costPerItem }],
});

describe("ttd_adjust_bids governance contract (effect class)", () => {
  let svc: {
    adjustBids: ReturnType<typeof vi.fn>;
    previewBidAdjustments: ReturnType<typeof vi.fn>;
    bulkCapacityCheck: typeof unlimitedBulkCapacityCheck;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkCapacityCheck: unlimitedBulkCapacityCheck,
      adjustBids: vi.fn().mockResolvedValue({
        results: [
          {
            adGroupId: "ag-1",
            success: true,
            outcome: "applied",
            previous: { RTBAttributes: { BaseBidCPM: { Amount: 3, CurrencyCode: "USD" } } },
            entity: { RTBAttributes: { BaseBidCPM: { Amount: 4.5, CurrencyCode: "USD" } } },
          },
        ],
      }),
      previewBidAdjustments: vi.fn().mockResolvedValue([
        {
          adGroupId: "ag-1",
          previous: { RTBAttributes: { BaseBidCPM: { Amount: 3, CurrencyCode: "USD" } } },
          rtb: { BaseBidCPM: { Amount: 4.5, CurrencyCode: "USD" } },
        },
      ]),
    };
    mockResolveSessionServices.mockReturnValue({ ttdService: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview and projected rows, no write or confirmation", async () => {
    const result = await adjustBidsLogic(
      { adjustments: [{ adGroupId: "ag-1", baseBidCpm: 4.5 }], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.adjustBids).not.toHaveBeenCalled();
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "bids_adjusted",
      summary: { entity_label: "ad_group", requested: 1 },
    });
    expect(result.results).toEqual([]);
    expect(result.projectedRows).toEqual([
      {
        index: 0,
        entityId: "ag-1",
        projected: true,
        changed: [
          {
            field: "RTBAttributes.BaseBidCPM",
            previous: { Amount: 3, CurrencyCode: "USD" },
            new: { Amount: 4.5, CurrencyCode: "USD" },
          },
        ],
      },
    ]);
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
      { adjustments: [{ adGroupId: "ag-1", baseBidCpm: 4.5 }] } as any,
      ctx,
      sdk
    );
    expect(svc.adjustBids).toHaveBeenCalledOnce();
    expect(result.results[0]).toEqual({
      adGroupId: "ag-1",
      success: true,
      outcome: "applied",
      changed: [
        {
          field: "RTBAttributes.BaseBidCPM",
          previous: { Amount: 3, CurrencyCode: "USD" },
          new: { Amount: 4.5, CurrencyCode: "USD" },
        },
      ],
    });
    expect(result.effect).toEqual({
      effectKind: "bids_adjusted",
      summary: { entity_label: "ad_group", requested: 1, succeeded: 1, failed: 0 },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => AdjustBidsOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await adjustBidsLogic(
      { adjustments: [{ adGroupId: "ag-1", baseBidCpm: 4.5 }] } as any,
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
          summary: { entity_label: "ad_group", requested: 1 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: adjusting bids on 1 ad group(s) would succeed");
    expect(content[0].text).not.toContain("succeeded");
  });
});
