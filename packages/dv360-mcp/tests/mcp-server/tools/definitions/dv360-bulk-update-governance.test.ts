import { RateLimiter } from "@cesteral/shared";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices, mockElicit } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
  mockElicit: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, elicitBulkMutationConfirmation: mockElicit };
});

import {
  bulkUpdateEntitiesLogic,
  bulkUpdateEntitiesResponseFormatter,
  BulkUpdateEntitiesOutputSchema,
} from "../../../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  entityType: "lineItem",
  advertiserId: "1234567",
  items: [
    { entityId: "1", data: { displayName: "A" }, updateMask: "displayName" },
    { entityId: "2", data: { displayName: "B" }, updateMask: "displayName" },
  ],
};

// basis: DV360 API v4 LineItem as `lineItems.get` returns it (required fields present).
const currentLineItem = (id: string) => ({
  advertiserId: "1234567",
  campaignId: "444",
  insertionOrderId: "333",
  lineItemId: id,
  displayName: `LI ${id}`,
  lineItemType: "LINE_ITEM_TYPE_DISPLAY_DEFAULT",
  entityStatus: "ENTITY_STATUS_ACTIVE",
  flight: { flightDateType: "LINE_ITEM_FLIGHT_DATE_TYPE_INHERITED" },
  budget: {
    budgetAllocationType: "LINE_ITEM_BUDGET_ALLOCATION_TYPE_UNLIMITED",
    budgetUnit: "BUDGET_UNIT_CURRENCY",
  },
  pacing: { pacingPeriod: "PACING_PERIOD_FLIGHT", pacingType: "PACING_TYPE_ASAP" },
  frequencyCap: { unlimited: true },
  partnerRevenueModel: {
    markupType: "PARTNER_REVENUE_MODEL_MARKUP_TYPE_TOTAL_MEDIA_COST_MARKUP",
    markupAmount: "0",
  },
  bidStrategy: { fixedBid: { bidAmountMicros: "1500000" } },
  containsEuPoliticalAds: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
});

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

describe("dv360_bulk_update_entities governance contract (effect class)", () => {
  let svc: {
    getEntity: ReturnType<typeof vi.fn>;
    getAdvertiserCurrency: ReturnType<typeof vi.fn>;
    updateEntity: ReturnType<typeof vi.fn>;
    bulkCapacityChecks: typeof unlimitedBulkCapacityChecks;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      getEntity: vi.fn(async (_type: string, ids: Record<string, string>) =>
        currentLineItem(ids.lineItemId)
      ),
      getAdvertiserCurrency: vi.fn().mockResolvedValue("USD"),
      updateEntity: vi.fn().mockResolvedValue({}),
      bulkCapacityChecks: unlimitedBulkCapacityChecks,
    };
    mockResolveSessionServices.mockReturnValue({ dv360Service: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_updated",
      summary: { entity_kind: "lineItem", requested: 2 },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run validates partial update items as updates against the current entity, and counts them", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(result.dryRun?.validationErrors).toEqual([]);
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(result.totalRequested).toBe(2);
    expect(svc.getEntity).toHaveBeenCalledTimes(2);
    expect(svc.updateEntity).not.toHaveBeenCalled();
  });

  it("dry_run reports an item whose entity cannot be read, against that item", async () => {
    svc.getEntity.mockRejectedValueOnce(new Error("not found"));
    const result = await bulkUpdateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.field).toBe("items.0.entityId");
  });

  it("dry_run flags an empty updateMask", async () => {
    const result = await bulkUpdateEntitiesLogic(
      {
        ...baseInput,
        items: [{ entityId: "1", data: { displayName: "A" }, updateMask: "   " }],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("EMPTY_UPDATE_MASK");
  });

  it("P4: dry_run flags an item whose data violates the per-entity update schema", async () => {
    // Non-empty data with an invalid entityStatus enum value passes the old
    // non-emptiness check but fails the update schema the execute path enforces.
    const result = await bulkUpdateEntitiesLogic(
      {
        ...baseInput,
        items: [
          {
            entityId: "1",
            data: { entityStatus: "NOT_A_REAL_STATUS" },
            updateMask: "entityStatus",
          },
        ],
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.length).toBeGreaterThan(0);
    expect(result.dryRun?.validationErrors.every((e) => e.field?.startsWith("items.0"))).toBe(true);
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.updateEntity).toHaveBeenCalledTimes(2);
    expect(result.effect).toEqual({
      effectKind: "entities_updated",
      summary: {
        entity_kind: "lineItem",
        requested: 2,
        succeeded: 2,
        failed: 0,
        partial_success: false,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkUpdateEntitiesResponseFormatter({
      confirmed: true,
      entityType: "lineItem",
      totalRequested: 0,
      successCount: 0,
      failureCount: 0,
      results: [],
      timestamp: "2026-06-03T00:00:00.000Z",
      dispatchedCapability: { operation: "bulk_job", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "entities_updated",
          summary: { entity_kind: "lineItem", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-updating 2 lineItem(s) would succeed");
    expect(content[0].text).not.toContain("Bulk update lineItem:");
  });
});
