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
  entityType: "campaign",
  accountId: "789",
  entityIds: ["123", "456"],
  status: "Paused",
};

describe("msads_bulk_update_status governance contract (effect class)", () => {
  let svc: {
    bulkUpdateStatus: ReturnType<typeof vi.fn>;
    quotaScope: { userId: string; customerId: string };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      quotaScope: { userId: "u1", customerId: "c1" },
      bulkUpdateStatus: vi.fn().mockResolvedValue({
        results: [
          { entityId: "123", success: true },
          { entityId: "456", success: false, error: "x" },
        ],
      }),
    };
    mockResolveSessionServices.mockReturnValue({ msadsService: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateStatus).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: { entity_kind: "campaign", requested: 2, target_status: "Paused" },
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

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateStatus).toHaveBeenCalledOnce();
    expect(result.effect).toEqual({
      effectKind: "entity_statuses_updated",
      summary: {
        entity_kind: "campaign",
        requested: 2,
        succeeded: 1,
        failed: 1,
        partial_success: true,
        target_status: "Paused",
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
      results: [],
      entityType: "campaign",
      successCount: 0,
      failureCount: 0,
      status: "Paused",
      timestamp: "2026-06-03T00:00:00.000Z",
      dispatchedCapability: { operation: "bulk_job", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "entity_statuses_updated",
          summary: { entity_kind: "campaign", requested: 2, target_status: "Paused" },
        },
      },
    } as any);
    expect(content[0].text).toContain(
      "Preview complete. No changes were sent.\nPreviewed: bulk status change of 2 campaign(s) to Paused."
    );
    expect(content[0].text).toContain("Outcome: would succeed.");
    expect(content[0].text).not.toContain("Bulk status update:");
  });

  it("execute passes the accountId parent through to the Update body", async () => {
    await bulkUpdateStatusLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateStatus).toHaveBeenCalledWith(
      "campaign",
      baseInput.entityIds,
      "Paused",
      ctx,
      "789"
    );
  });

  it("refuses a keyword batch without adGroupId before prompting", async () => {
    await expect(
      bulkUpdateStatusLogic(
        { entityType: "keyword", entityIds: ["1"], status: "Paused" } as any,
        ctx,
        sdk
      )
    ).rejects.toThrow(/adGroupId is required/);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateStatus).not.toHaveBeenCalled();
  });

  it("only accepts entity types with a settable Status", async () => {
    const { BulkUpdateStatusInputSchema } = await import(
      "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js"
    );
    for (const entityType of ["budget", "label", "audience", "adExtension"]) {
      expect(() =>
        BulkUpdateStatusInputSchema.parse({ entityType, entityIds: ["1"], status: "Paused" })
      ).toThrow();
    }
  });
});
