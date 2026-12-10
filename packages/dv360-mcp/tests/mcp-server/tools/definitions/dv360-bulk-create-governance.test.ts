import { RateLimiter } from "@cesteral/shared";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  bulkCreateEntitiesLogic,
  bulkCreateEntitiesResponseFormatter,
  BulkCreateEntitiesOutputSchema,
} from "../../../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  entityType: "lineItem",
  advertiserId: "1234567",
  items: [{ displayName: "A" }, { displayName: "B" }],
};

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

describe("dv360_bulk_create_entities governance contract (effect class)", () => {
  let svc: {
    bulkCreateEntities: ReturnType<typeof vi.fn>;
    bulkCapacityChecks: typeof unlimitedBulkCapacityChecks;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkCapacityChecks: unlimitedBulkCapacityChecks,
      bulkCreateEntities: vi.fn().mockResolvedValue([
        { success: true, entity: {}, outcome: "applied" },
        { success: true, entity: {}, outcome: "applied" },
      ]),
    };
    mockResolveSessionServices.mockReturnValue({ dv360Service: svc });
  });

  it("dry_run returns a symbolic effect preview, no API call", async () => {
    const result = await bulkCreateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).not.toHaveBeenCalled();
    expect(result.totalRequested).toBe(baseInput.items.length);
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_created",
      summary: { entity_kind: "lineItem", requested: 2 },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkCreateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags an empty item object", async () => {
    const result = await bulkCreateEntitiesLogic(
      { ...baseInput, items: [{ displayName: "A" }, {}], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    // The empty item surfaces an explicit EMPTY_ITEM error (finding M5 also adds
    // per-entity create-schema validation, so incomplete items report Zod issues
    // too — the empty-object error must still be present and actionable).
    expect(result.dryRun?.validationErrors.some((e) => e.code === "EMPTY_ITEM")).toBe(true);
  });

  it("dry_run flags items that violate the per-entity create schema (M5)", async () => {
    // Stub payloads that are non-empty but miss required create fields must now
    // be reported as "would FAIL" — the dry-run applies the same per-entity
    // schema dv360_create_entity documents, so preview matches what the API
    // would reject.
    const result = await bulkCreateEntitiesLogic(
      { ...baseInput, items: [{ displayName: "A" }], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.length).toBeGreaterThan(0);
    expect(result.dryRun?.validationErrors.every((e) => e.field?.startsWith("items.0"))).toBe(true);
  });

  describe("containsEuPoliticalAds on line items (advertiser-level inheritance)", () => {
    const EU = "EU_POLITICAL_ADS_REQUIRED";
    const euErrors = (result: any) =>
      result.dryRun.validationErrors.filter((e: any) => e.code === EU);
    const withAdvertiser = (value: string | undefined) => {
      (svc as any).getEntity = vi
        .fn()
        .mockResolvedValue({ advertiserId: "1234567", containsEuPoliticalAds: value });
    };

    it("flags each item that omits the field when the advertiser does not declare it", async () => {
      withAdvertiser(undefined);
      const result = await bulkCreateEntitiesLogic(
        {
          ...baseInput,
          items: [
            { displayName: "A" },
            {
              displayName: "B",
              containsEuPoliticalAds: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
            },
            { displayName: "C" },
          ],
          dry_run: true,
        } as any,
        ctx,
        sdk
      );
      expect(result.dryRun?.wouldSucceed).toBe(false);
      expect(euErrors(result).map((e: any) => e.field)).toEqual([
        "items.0.containsEuPoliticalAds",
        "items.2.containsEuPoliticalAds",
      ]);
    });

    it("reads the advertiser once per call, not once per item", async () => {
      withAdvertiser(undefined);
      await bulkCreateEntitiesLogic(
        { ...baseInput, items: [{ displayName: "A" }, { displayName: "B" }], dry_run: true } as any,
        ctx,
        sdk
      );
      expect((svc as any).getEntity).toHaveBeenCalledTimes(1);
      expect((svc as any).getEntity.mock.calls[0][0]).toBe("advertiser");
    });

    it("does not flag items when the advertiser declares DOES_NOT_CONTAIN", async () => {
      withAdvertiser("DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
      const result = await bulkCreateEntitiesLogic(
        { ...baseInput, dry_run: true } as any,
        ctx,
        sdk
      );
      expect(euErrors(result)).toEqual([]);
    });

    it("still requires the field when the advertiser declares CONTAINS", async () => {
      withAdvertiser("CONTAINS_EU_POLITICAL_ADVERTISING");
      const result = await bulkCreateEntitiesLogic(
        { ...baseInput, dry_run: true } as any,
        ctx,
        sdk
      );
      expect(euErrors(result)).toHaveLength(baseInput.items.length);
    });

    it("does not read the advertiser when every item sets the field", async () => {
      withAdvertiser(undefined);
      await bulkCreateEntitiesLogic(
        {
          ...baseInput,
          items: [
            { displayName: "A", containsEuPoliticalAds: "CONTAINS_EU_POLITICAL_ADVERTISING" },
          ],
          dry_run: true,
        } as any,
        ctx,
        sdk
      );
      expect((svc as any).getEntity).not.toHaveBeenCalled();
    });

    it("applies only to line items", async () => {
      withAdvertiser(undefined);
      const result = await bulkCreateEntitiesLogic(
        { ...baseInput, entityType: "campaign", dry_run: true } as any,
        ctx,
        sdk
      );
      expect(euErrors(result)).toEqual([]);
      expect((svc as any).getEntity).not.toHaveBeenCalled();
    });
  });

  it("execute rejects an empty item before any API call (M4 regression)", async () => {
    await expect(
      bulkCreateEntitiesLogic({ ...baseInput, items: [{ name: "A" }, {}] } as any, ctx, sdk)
    ).rejects.toThrow(/Invalid bulk create payload/);
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    // Execute mirrors create_entity: the API validates items (partial success),
    // so the batch is still dispatched even though the stub payloads are thin.
    const result = await bulkCreateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).toHaveBeenCalledOnce();
    expect(result.successCount).toBe(2);
    expect(result.effect).toEqual({
      effectKind: "entities_created",
      summary: {
        entity_kind: "lineItem",
        requested: 2,
        succeeded: 2,
        failed: 0,
        partial_success: false,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkCreateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkCreateEntitiesResponseFormatter({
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
          effectKind: "entities_created",
          summary: { entity_kind: "lineItem", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-creating 2 lineItem(s) would succeed");
    expect(content[0].text).not.toContain("Bulk create lineItem:");
  });
});
