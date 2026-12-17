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
  return { ...actual, elicitBulkStatusChangeConfirmation: mockElicit };
});

import {
  bulkUpdateStatusLogic,
  bulkUpdateStatusResponseFormatter,
  BulkUpdateStatusOutputSchema,
} from "../../../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  entityType: "lineItem",
  advertiserId: "1234567",
  entityIds: ["5678901", "5678902"],
  status: "ENTITY_STATUS_PAUSED",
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

describe("dv360_bulk_update_status governance contract (effect class)", () => {
  let svc: {
    getEntity: ReturnType<typeof vi.fn>;
    updateEntity: ReturnType<typeof vi.fn>;
    bulkCapacityChecks: typeof unlimitedBulkCapacityChecks;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkCapacityChecks: unlimitedBulkCapacityChecks,
      getEntity: vi
        .fn()
        .mockResolvedValueOnce({ displayName: "LI A", entityStatus: "ENTITY_STATUS_ACTIVE" })
        .mockRejectedValueOnce(new Error("boom")),
      updateEntity: vi.fn().mockResolvedValue({}),
    };
    mockResolveSessionServices.mockReturnValue({ dv360Service: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run reads each entity and projects its status change, no confirmation or write", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.getEntity).toHaveBeenCalledTimes(2);
    expect(svc.updateEntity).not.toHaveBeenCalled();
    expect(result.totalRequested).toBe(baseInput.entityIds.length);
    expect(result.results).toEqual([]);
    // #514: the readable entity projects previous -> new; the unreadable one
    // carries an error and no changed values.
    expect(result.projectedRows).toEqual([
      {
        index: 0,
        entityId: "5678901",
        projected: true,
        changed: [
          { field: "entityStatus", previous: "ENTITY_STATUS_ACTIVE", new: "ENTITY_STATUS_PAUSED" },
        ],
      },
      {
        index: 1,
        entityId: "5678902",
        projected: true,
        error: "Could not read lineItem 5678902: boom",
      },
    ]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: { entity_kind: "lineItem", requested: 2, target_status: "ENTITY_STATUS_PAUSED" },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkUpdateStatusOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags an empty entity ID", async () => {
    const result = await bulkUpdateStatusLogic(
      { ...baseInput, entityIds: [""], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_ENTITY_ID");
  });

  it("P4: dry_run flags a non-numeric entity ID (would 400/404 at execute)", async () => {
    const result = await bulkUpdateStatusLogic(
      { ...baseInput, entityIds: ["not-a-number"], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_ENTITY_ID");
    expect(result.dryRun?.validationErrors[0]?.message).toContain("numeric");
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.updateEntity).toHaveBeenCalledOnce();
    expect(result.effect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: {
        entity_kind: "lineItem",
        requested: 2,
        succeeded: 1,
        failed: 1,
        partial_success: true,
        target_status: "ENTITY_STATUS_PAUSED",
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkUpdateStatusOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.getEntity).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkUpdateStatusResponseFormatter({
      confirmed: true,
      results: [],
      successful: [],
      failed: [],
      totalRequested: 0,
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
          effectKind: "entity_statuses_updated",
          summary: { entity_kind: "lineItem", requested: 2, target_status: "ENTITY_STATUS_PAUSED" },
        },
      },
    } as any);
    expect(content[0].text).toContain(
      "Dry run: bulk status change of 2 entity(s) to ENTITY_STATUS_PAUSED would succeed"
    );
    expect(content[0].text).not.toContain("Bulk status update completed");
  });
});
