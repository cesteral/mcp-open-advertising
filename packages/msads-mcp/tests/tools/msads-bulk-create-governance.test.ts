import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  bulkCreateEntitiesLogic,
  bulkCreateEntitiesResponseFormatter,
  BulkCreateEntitiesOutputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  entityType: "adGroup",
  campaignId: "123",
  items: [{ Name: "A" }, { Name: "B" }],
};

describe("msads_bulk_create_entities governance contract (effect class)", () => {
  let svc: {
    bulkCreateEntities: ReturnType<typeof vi.fn>;
    quotaScope: { userId: string; customerId: string };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      quotaScope: { userId: "u1", customerId: "c1" },
      bulkCreateEntities: vi.fn().mockResolvedValue([
        { index: 0, entityId: "1", success: true, outcome: "applied" },
        { index: 1, entityId: "2", success: true, outcome: "applied" },
      ]),
    };
    mockResolveSessionServices.mockReturnValue({ msadsService: svc });
  });

  it("dry_run returns a symbolic effect preview, no API call", async () => {
    const result = await bulkCreateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_created",
      summary: { entity_kind: "adGroup", requested: 2 },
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
      { ...baseInput, items: [{ Name: "A" }, {}], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("EMPTY_ITEM");
  });

  it("execute rejects an empty item before any API call (M4 regression)", async () => {
    await expect(
      bulkCreateEntitiesLogic({ ...baseInput, items: [{ name: "A" }, {}] } as any, ctx, sdk)
    ).rejects.toThrow(/Invalid bulk create payload/);
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await bulkCreateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).toHaveBeenCalledOnce();
    expect(result.totalItems).toBe(2);
    expect(result.effect).toEqual({
      effectKind: "entities_created",
      summary: {
        entity_kind: "adGroup",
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

  it("a mixed batch types each row and counts successes and failures", async () => {
    svc.bulkCreateEntities.mockResolvedValue([
      { index: 0, entityId: "1", success: true, outcome: "applied" },
      { index: 1, success: false, error: "InvalidName", errorCode: "E101", outcome: "unknown" },
    ]);
    const result = await bulkCreateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.results).toEqual([
      { index: 0, entityId: "1", success: true, outcome: "applied" },
      { index: 1, success: false, error: "InvalidName", errorCode: "E101", outcome: "unknown" },
    ]);
    // A mixed batch is unknown at batch level.
    expect(result.writeOutcome).toMatchObject({ state: "unknown" });
    expect(() => BulkCreateEntitiesOutputSchema.parse(result)).not.toThrow();
    // index and success are required on every row
    expect(() =>
      BulkCreateEntitiesOutputSchema.parse({ ...result, results: [{ entityId: "1" }] })
    ).toThrow();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkCreateEntitiesResponseFormatter({
      results: [],
      entityType: "adGroup",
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
          effectKind: "entities_created",
          summary: { entity_kind: "adGroup", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-creating 2 adGroup(s) would succeed");
    expect(content[0].text).not.toContain("Bulk created");
  });

  it("execute passes the campaignId parent through to the Add body", async () => {
    await bulkCreateEntitiesLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).toHaveBeenCalledWith("adGroup", baseInput.items, ctx, "123");
  });

  it("dry_run and execute refuse an ad-group batch without campaignId (AddAdGroups needs CampaignId)", async () => {
    const { campaignId: _omit, ...noParent } = baseInput;
    const dry = await bulkCreateEntitiesLogic({ ...noParent, dry_run: true } as any, ctx, sdk);
    expect(dry.dryRun?.wouldSucceed).toBe(false);
    expect(dry.dryRun?.validationErrors).toEqual([
      expect.objectContaining({ code: "MISSING_PARENT_ID", field: "campaignId" }),
    ]);
    await expect(bulkCreateEntitiesLogic({ ...noParent } as any, ctx, sdk)).rejects.toThrow(
      /campaignId is required/
    );
    expect(svc.bulkCreateEntities).not.toHaveBeenCalled();
  });

  it("parentless entity types (budget) need no parent ID", async () => {
    const dry = await bulkCreateEntitiesLogic(
      { entityType: "budget", items: [{ Name: "b", Amount: 5 }], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(dry.dryRun?.wouldSucceed).toBe(true);
  });
});
