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
  return { ...actual, elicitBulkDeleteConfirmation: mockElicit };
});

import {
  deleteEntityLogic,
  DeleteEntityOutputSchema,
} from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;
const baseInput = {
  entityType: "campaign",
  entityIds: ["123456", "789012"],
  additionalParams: { AccountId: "987654321" },
};

describe("msads_delete_entity governance contract (effect class)", () => {
  let svc: { deleteEntity: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = { deleteEntity: vi.fn().mockResolvedValue({ ok: true }) };
    mockResolveSessionServices.mockReturnValue({ boundAccountId: "987654321", msadsService: svc });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await deleteEntityLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.deleteEntity).not.toHaveBeenCalled();
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_deleted",
      summary: { entity_kind: "campaign", requested: 2 },
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "bulk_job",
      canonicalEntityKind: null,
    });
    expect(() => DeleteEntityOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags an empty entity id", async () => {
    const result = await deleteEntityLogic(
      { ...baseInput, entityIds: ["  "], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_ENTITY_ID");
  });

  // basis: each Delete operation's Request Body Elements (MicrosoftDocs/Advertising
  // @ main, read 2026-10-01, advertising/bingads-13/campaign-management-service/):
  // deletecampaigns.md AccountId, deleteadgroups.md CampaignId, deleteads.md
  // AdGroupId, deleteadextensions.md AccountId, deletekeywords.md AdGroupId and
  // AssetGroupId; deletebudgets.md / deleteaudiences.md / deletelabels.md none.
  it.each([
    ["campaign", "AccountId"],
    ["adGroup", "CampaignId"],
    ["ad", "AdGroupId"],
    ["adExtension", "AccountId"],
    ["keyword", "AdGroupId"],
  ])("dry_run flags a %s delete without additionalParams.%s", async (entityType, field) => {
    const result = await deleteEntityLogic(
      { entityType, entityIds: ["1"], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors).toEqual([
      expect.objectContaining({ code: "MISSING_PARENT_ID", field: "additionalParams" }),
    ]);
    expect(result.dryRun?.validationErrors[0]?.message).toContain(`additionalParams.${field}`);
    expect(svc.deleteEntity).not.toHaveBeenCalled();
  });

  it("dry_run does not take a camelCase key for the request-body parent", async () => {
    const result = await deleteEntityLogic(
      { ...baseInput, additionalParams: { accountId: "987654321" }, dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
  });

  it.each([
    ["campaign", { AccountId: 987654321 }],
    ["adGroup", { CampaignId: "111" }],
    ["ad", { AdGroupId: "222" }],
    ["keyword", { AdGroupId: "222" }],
    ["keyword", { AssetGroupId: "333" }],
    ["adExtension", { AccountId: "987654321" }],
    ["budget", undefined],
    ["audience", undefined],
    ["label", undefined],
  ])("dry_run accepts a %s delete with %j", async (entityType, additionalParams) => {
    const result = await deleteEntityLogic(
      { entityType, entityIds: ["1"], additionalParams, dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.validationErrors).toEqual([]);
    expect(result.dryRun?.wouldSucceed).toBe(true);
  });

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.deleteEntity).toHaveBeenCalledOnce();
    expect(result.successCount).toBe(2);
    expect(result.effect).toEqual({
      effectKind: "entities_deleted",
      summary: {
        entity_kind: "campaign",
        requested: 2,
        succeeded: 2,
        failed: 0,
        partial_success: false,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(result.failureCount).toBe(0);
    expect(() => DeleteEntityOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("parses Microsoft Ads PartialErrors into honest succeeded/failed counts", async () => {
    // HTTP 200 with a per-item failure: item at Index 1 was rejected.
    svc.deleteEntity.mockResolvedValueOnce({
      PartialErrors: [{ Index: 1, Code: 1100, Message: "EntityNotExist" }],
    });
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.effect?.summary).toEqual({
      entity_kind: "campaign",
      requested: 2,
      succeeded: 1,
      failed: 1,
      partial_success: true,
    });
    expect(() => DeleteEntityOutputSchema.parse(result)).not.toThrow();
  });

  it("declined confirmation reports the capability, no effect", async () => {
    mockElicit.mockResolvedValue(false);
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.deleteEntity).not.toHaveBeenCalled();
    expect(result.confirmed).toBe(false);
    expect(result.effect).toBeUndefined();
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
  });
});
