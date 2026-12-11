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
  entityType: "order",
  profileId: "1234567890",
  items: [{ name: "A" }, { name: "B" }],
};

describe("amazon_dsp_bulk_create_entities governance contract (effect class)", () => {
  let svc: { bulkCreateEntities: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      bulkCreateEntities: vi.fn().mockResolvedValue({
        results: [
          { success: true, outcome: "applied" },
          { success: false, outcome: "unknown", error: "x" },
        ],
      }),
    };
    mockResolveSessionServices.mockReturnValue({
      amazonDspService: svc,
      boundProfileId: "1234567890",
    } as any);
  });

  it("dry_run returns a symbolic effect preview, no API call", async () => {
    const result = await bulkCreateEntitiesLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(svc.bulkCreateEntities).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "entities_created",
      summary: { entity_kind: "order", requested: 2 },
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
      { ...baseInput, items: [{ name: "A" }, {}], dry_run: true } as any,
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
    expect(result.successCount).toBe(1);
    expect(result.effect).toEqual({
      effectKind: "entities_created",
      summary: {
        entity_kind: "order",
        requested: 2,
        succeeded: 1,
        failed: 1,
        partial_success: true,
      },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => BulkCreateEntitiesOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = bulkCreateEntitiesResponseFormatter({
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
          summary: { entity_kind: "order", requested: 2 },
        },
      },
    } as any);
    expect(content[0].text).toContain("Dry run: bulk-creating 2 order(s) would succeed");
    expect(content[0].text).not.toContain("[0]:");
  });
});

describe("amazon_dsp_bulk_create_entities text", () => {
  it("names each created entity by its new id, not its full JSON", () => {
    const content = bulkCreateEntitiesResponseFormatter({
      totalRequested: 2,
      successCount: 1,
      failureCount: 1,
      results: [
        {
          index: 0,
          success: true,
          outcome: "applied",
          entity: {
            adGroupId: "592345678901234",
            campaignId: "581234567890123",
            name: "TEST ad group 2",
          },
        },
        { index: 1, success: false, outcome: "refused", error: "no category" },
      ],
      timestamp: "2026-12-11T00:00:00.000Z",
      effect: {
        effectKind: "entities_created",
        summary: {
          entity_kind: "lineItem",
          requested: 2,
          succeeded: 1,
          failed: 1,
          partial_success: true,
        },
      },
      dispatchedCapability: { operation: "bulk_job", canonicalEntityKind: null },
    } as any);
    expect(content[0].text).toContain("[0]: created adGroupId 592345678901234 — TEST ad group 2");
    expect(content[0].text).toContain("[1]: FAILED - no category");
    expect(content[0].text).not.toContain("campaignId");
  });
});
