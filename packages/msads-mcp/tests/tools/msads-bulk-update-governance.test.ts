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
  entityType: "campaign",
  accountId: "789",
  items: [
    { Id: 123, DailyBudget: 100 },
    { Id: 456, DailyBudget: 200 },
  ],
};

describe("msads_bulk_update_entities governance contract (effect class)", () => {
  let svc: {
    bulkUpdateEntities: ReturnType<typeof vi.fn>;
    quotaScope: { userId: string; customerId: string };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      quotaScope: { userId: "u1", customerId: "c1" },
      bulkUpdateEntities: vi.fn().mockResolvedValue([
        { index: 0, entityId: "123", success: true, outcome: "applied" },
        { index: 1, entityId: "456", success: true, outcome: "applied" },
      ]),
    };
    mockResolveSessionServices.mockReturnValue({ boundAccountId: "789", msadsService: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateEntities).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_updated",
      summary: { entity_kind: "campaign", requested: 2 },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags an item missing an Id", async () => {
    const result = await bulkUpdateEntitiesLogic(
      { ...baseInput, items: [{ DailyBudget: 100 }], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("MISSING_ID");
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateEntities).toHaveBeenCalledOnce();
    expect(result.totalItems).toBe(2);
    expect(result.effect).toEqual({
      effectKind: "entities_updated",
      summary: {
        entity_kind: "campaign",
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
    expect(svc.bulkUpdateEntities).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });

  it("a mixed batch types each row and counts successes and failures", async () => {
    svc.bulkUpdateEntities.mockResolvedValue([
      { index: 0, entityId: "1", success: true, outcome: "applied" },
      { index: 1, success: false, error: "InvalidName", errorCode: "E101", outcome: "unknown" },
    ]);
    const result = await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.results).toEqual([
      {
        index: 0,
        entityId: "1",
        success: true,
        outcome: "applied",
        changed: expect.any(Array),
      },
      { index: 1, success: false, error: "InvalidName", errorCode: "E101", outcome: "unknown" },
    ]);
    // A mixed batch is unknown at batch level.
    expect(result.writeOutcome).toMatchObject({ state: "unknown" });
    expect(() => BulkUpdateEntitiesOutputSchema.parse(result)).not.toThrow();
    // index and success are required on every row
    expect(() =>
      BulkUpdateEntitiesOutputSchema.parse({ ...result, results: [{ entityId: "1" }] })
    ).toThrow();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkUpdateEntitiesResponseFormatter({
      confirmed: true,
      results: [],
      entityType: "campaign",
      totalItems: 0,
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
          summary: { entity_kind: "campaign", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-updating 2 campaign(s) would succeed");
    expect(content[0].text).not.toContain("Bulk updated");
  });

  it("execute passes the accountId parent through to the Update body", async () => {
    await bulkUpdateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkUpdateEntities).toHaveBeenCalledWith("campaign", baseInput.items, ctx, "789");
  });

  it("refuses a campaign batch without accountId before prompting (UpdateCampaigns needs AccountId)", async () => {
    const { accountId: _omit, ...noParent } = baseInput;
    const dry = await bulkUpdateEntitiesLogic({ ...noParent, dry_run: true } as any, ctx, sdk);
    expect(dry.dryRun?.validationErrors).toEqual([
      expect.objectContaining({ code: "MISSING_PARENT_ID", field: "accountId" }),
    ]);
    await expect(bulkUpdateEntitiesLogic({ ...noParent } as any, ctx, sdk)).rejects.toThrow(
      /accountId is required/
    );
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.bulkUpdateEntities).not.toHaveBeenCalled();
  });
});
