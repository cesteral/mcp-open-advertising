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
  return { ...actual, elicitBulkStatusChangeConfirmation: mockElicit };
});

import {
  bulkUpdateStatusLogic,
  bulkUpdateStatusResponseFormatter,
  BulkUpdateStatusOutputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  profileId: "123456",
  entityType: "campaign",
  entityIds: ["111", "222"],
  status: "ARCHIVED",
};

describe("cm360_bulk_update_status governance contract (effect class)", () => {
  let svc: { bulkUpdateStatus: ReturnType<typeof vi.fn>; getEntity: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkUpdateStatus: vi.fn().mockResolvedValue([
        {
          entityId: "111",
          success: true,
          outcome: "applied",
          previous: { id: "111", archived: false },
          entity: { id: "111", archived: true },
        },
        { entityId: "222", success: false, outcome: "unknown", error: "x" },
      ]),
      getEntity: vi.fn(async (_type: string, _profile: string, id: string) => ({
        id,
        archived: false,
        activeStatus: "PLACEMENT_STATUS_ACTIVE",
      })),
    };
    mockResolveSessionServices.mockReturnValue({ cm360Service: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateStatus).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: { entity_kind: "campaign", requested: 2, target_status: "ARCHIVED" },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkUpdateStatusOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  // Parity with the execute path: an unmapped (entityType, status) pair would
  // fail every item, so the dry run must not predict success for it.
  it.each([
    ["campaign", "PAUSED"],
    ["site", "ARCHIVED"],
    ["advertiser", "ACTIVE"],
  ])("dry_run flags an unmapped status (%s -> %s)", async (entityType, status) => {
    const result = await bulkUpdateStatusLogic(
      { ...baseInput, entityType, status, dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.map((e) => e.code)).toContain("UNSUPPORTED_STATUS");
    expect(svc.bulkUpdateStatus).not.toHaveBeenCalled();
  });

  it("dry_run still predicts success for a mapped status (placement PAUSED)", async () => {
    const result = await bulkUpdateStatusLogic(
      { ...baseInput, entityType: "placement", status: "PAUSED", dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(true);
    // Each entity is read to project its change (#514).
    expect(result.projectedRows).toEqual([
      {
        index: 0,
        entityId: "111",
        projected: true,
        changed: [
          {
            field: "activeStatus",
            previous: "PLACEMENT_STATUS_ACTIVE",
            new: "PLACEMENT_STATUS_INACTIVE",
          },
        ],
      },
      {
        index: 1,
        entityId: "222",
        projected: true,
        changed: [
          {
            field: "activeStatus",
            previous: "PLACEMENT_STATUS_ACTIVE",
            new: "PLACEMENT_STATUS_INACTIVE",
          },
        ],
      },
    ]);
  });

  it("dry_run flags an empty entity ID", async () => {
    const result = await bulkUpdateStatusLogic(
      { ...baseInput, entityIds: [" "], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_ENTITY_ID");
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateStatus).toHaveBeenCalledOnce();
    // The applied row reports the status it changed, from the read the write
    // already makes (#514); the failed row reports none.
    expect(result.results[0]?.changed).toEqual([{ field: "archived", previous: false, new: true }]);
    expect(result.results[1]?.changed).toBeUndefined();
    expect(result.effect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: {
        entity_kind: "campaign",
        requested: 2,
        succeeded: 1,
        failed: 1,
        partial_success: true,
        target_status: "ARCHIVED",
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkUpdateStatusOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateStatus).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkUpdateStatusResponseFormatter({
      confirmed: true,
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
          effectKind: "entity_statuses_updated",
          summary: { entity_kind: "campaign", requested: 2, target_status: "ARCHIVED" },
        },
      },
    } as any);
    expect(content[0].text).toContain(
      "Dry run: bulk status change of 2 entity(s) to ARCHIVED would succeed"
    );
    expect(content[0].text).not.toContain("Bulk status update:");
  });
});
