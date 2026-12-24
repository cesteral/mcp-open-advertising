import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices, mockElicit } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
  mockElicit: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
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
} from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  entityType: "adSet",
  items: [
    { entityId: "1", data: { daily_budget: 100 } },
    { entityId: "2", data: { daily_budget: 200 } },
  ],
};

describe("meta_bulk_update_entities governance contract (effect class)", () => {
  let svc: Record<"bulkUpdateEntities" | "getEntity", ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      quotaScope: { quotaUser: "u-1" },
      getEntity: vi.fn().mockResolvedValue({ status: "ACTIVE", daily_budget: "50" }),
      bulkUpdateEntities: vi.fn().mockResolvedValue({
        results: [
          { entityId: "1", success: true, outcome: "applied" },
          { entityId: "2", success: false, error: "x", outcome: "unknown" },
        ],
      }),
    };
    mockResolveSessionServices.mockReturnValue({ metaService: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, reads each entity, no confirmation or write", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateEntities).not.toHaveBeenCalled();
    expect(svc.getEntity).toHaveBeenCalledTimes(2);
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_updated",
      summary: { entity_kind: "adSet", requested: 2 },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags an empty update payload", async () => {
    const result = await bulkUpdateEntitiesLogic(
      { ...baseInput, items: [{ entityId: "1", data: {} }], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("EMPTY_UPDATE");
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateEntities).toHaveBeenCalledOnce();
    expect(result.effect).toEqual({
      effectKind: "entities_updated",
      summary: {
        entity_kind: "adSet",
        requested: 2,
        succeeded: 1,
        failed: 1,
        partial_success: true,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateEntities).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkUpdateEntitiesResponseFormatter({
      confirmed: true,
      results: [],
      successCount: 0,
      failureCount: 0,
      timestamp: "2026-06-03T00:00:00.000Z",
      dispatchedCapability: { operation: "bulk_job", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "entities_updated",
          summary: { entity_kind: "adSet", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-updating 2 adSet(s) would succeed");
    expect(content[0].text).not.toContain("Bulk update:");
  });
});
