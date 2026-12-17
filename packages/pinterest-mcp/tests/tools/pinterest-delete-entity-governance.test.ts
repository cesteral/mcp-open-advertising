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
  deleteEntityResponseFormatter,
  deleteEntityTool,
  DeleteEntityOutputSchema,
} from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;
const baseInput = {
  entityType: "campaign",
  adAccountId: "1234567890",
  entityIds: ["1800111", "1800222"],
};

describe("pinterest_delete_entity governance contract (effect class)", () => {
  let svc: { deleteEntity: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      quotaScope: { quotaUser: "u-1" },
      deleteEntity: vi.fn().mockResolvedValue({
        removal: "archived",
        results: [
          { entityId: "1800111", success: true, outcome: "applied" },
          { entityId: "1800222", success: true, outcome: "applied" },
        ],
      }),
    };
    mockResolveSessionServices.mockReturnValue({
      boundAdAccountId: "1234567890",
      pinterestService: svc,
    });
    mockElicit.mockResolvedValue(true);
  });

  it("dry_run returns a symbolic effect preview, no confirmation or API call", async () => {
    const result = await deleteEntityLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockElicit).not.toHaveBeenCalled();
    expect(svc.deleteEntity).not.toHaveBeenCalled();
    expect(result.deleted).toBe(false);
    expect(result.removal).toBe("archived");
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_deleted",
      summary: { entity_kind: "campaign", removal: "archived", requested: 2 },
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

  it("execute returns the batch effect identity + null-kind capability", async () => {
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.deleteEntity).toHaveBeenCalledOnce();
    expect(result.deleted).toBe(true);
    expect(result.successCount).toBe(2);
    expect(result.failureCount).toBe(0);
    expect(result.effect).toEqual({
      effectKind: "entities_deleted",
      summary: {
        entity_kind: "campaign",
        removal: "archived",
        requested: 2,
        succeeded: 2,
        failed: 0,
        partial_success: false,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => DeleteEntityOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("execute reports honest partial-failure counts (one id rejected)", async () => {
    svc.deleteEntity.mockResolvedValueOnce({
      removal: "archived",
      results: [
        { entityId: "1800111", success: true, outcome: "applied" },
        { entityId: "1800222", success: false, error: "404 not found", outcome: "unknown" },
      ],
    });
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    expect(result.deleted).toBe(false);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.effect?.summary).toEqual({
      entity_kind: "campaign",
      removal: "archived",
      requested: 2,
      succeeded: 1,
      failed: 1,
      partial_success: true,
    });
    expect(() => DeleteEntityOutputSchema.parse(result)).not.toThrow();
  });

  it("creative (Pin) removal is reported as a real delete", async () => {
    svc.deleteEntity.mockResolvedValueOnce({
      removal: "deleted",
      results: [{ entityId: "900", success: true, outcome: "applied" }],
    });
    const result = await deleteEntityLogic(
      { ...baseInput, entityType: "creative", entityIds: ["900"] } as any,
      ctx,
      sdk
    );
    expect(result.removal).toBe("deleted");
    expect(result.effect?.summary.removal).toBe("deleted");
    const dry = await deleteEntityLogic(
      { ...baseInput, entityType: "creative", entityIds: ["900"], dry_run: true } as any,
      ctx,
      sdk
    );
    expect(dry.dryRun?.expectedEffect?.summary.removal).toBe("deleted");
  });

  it("formatter says campaigns were archived, not deleted", async () => {
    const result = await deleteEntityLogic({ ...baseInput } as any, ctx, sdk);
    const text = deleteEntityResponseFormatter(result)[0].text;
    expect(text).toContain("ARCHIVED");
    expect(text).toContain("1800111: archived");
    expect(text).not.toMatch(/: deleted/);
  });

  it("description states that campaign/adGroup/ad are archived, not deleted", () => {
    expect(deleteEntityTool.description).toMatch(/ARCHIVES/);
    expect(deleteEntityTool.description).toContain('status: "ARCHIVED"');
    expect(deleteEntityTool.description).not.toMatch(/\/delete\/ endpoint/);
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
