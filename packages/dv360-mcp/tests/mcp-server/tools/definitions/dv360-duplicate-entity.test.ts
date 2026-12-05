import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { extractZodShape } from "@cesteral/shared";
import {
  duplicateEntityLogic,
  duplicateEntityResponseFormatter,
  DuplicateEntityInputSchema,
} from "../../../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

describe("dv360_duplicate_entity governance contract", () => {
  let svc: {
    duplicateEntity: ReturnType<typeof vi.fn>;
    getEntity: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      duplicateEntity: vi.fn().mockResolvedValue({
        insertionOrderId: "io-COPY-1",
        displayName: "Source IO - Copy",
        entityStatus: "ENTITY_STATUS_DRAFT",
      }),
      getEntity: vi.fn(),
    };
    mockResolveSessionServices.mockReturnValue({ dv360Service: svc });
  });

  it("dry_run reads the source and projects the DRAFT IO copy, no API call", async () => {
    svc.getEntity.mockResolvedValue({
      insertionOrderId: "io-SRC-1",
      displayName: "Source IO",
      entityStatus: "ENTITY_STATUS_ACTIVE",
    });

    const result = await duplicateEntityLogic(
      {
        entityType: "insertionOrder",
        advertiserId: "adv-1",
        insertionOrderId: "io-SRC-1",
        dry_run: true,
      } as any,
      ctx,
      sdk
    );

    expect(svc.duplicateEntity).not.toHaveBeenCalled();
    expect(svc.getEntity).toHaveBeenCalledWith(
      "insertionOrder",
      { advertiserId: "adv-1", insertionOrderId: "io-SRC-1" },
      ctx
    );
    // CreateInsertionOrder only accepts ENTITY_STATUS_DRAFT (v4 Discovery), so
    // the IO copy lands DRAFT (canonicalizes to "unknown"), never PAUSED.
    expect(result.dryRun?.expectedPostState?.status).toEqual({
      canonical: "unknown",
      platformRaw: "ENTITY_STATUS_DRAFT",
    });
    // The copy has no entity ID yet pre-duplicate.
    expect(result.dryRun?.expectedPostState?.platformEntityId).toBe("");
    // The service renames the copy `Copy of {source}` by default.
    expect(result.dryRun?.expectedPostState?.displayName).toBe("Copy of Source IO");
    expect(result.dispatchedCapability).toEqual({
      operation: "duplicate",
      canonicalEntityKind: "insertion_order",
    });
  });

  it("dry_run honors an explicit displayName for the copy", async () => {
    svc.getEntity.mockResolvedValue({
      insertionOrderId: "io-SRC-1",
      displayName: "Source IO",
      entityStatus: "ENTITY_STATUS_ACTIVE",
    });
    const result = await duplicateEntityLogic(
      {
        entityType: "insertionOrder",
        advertiserId: "adv-1",
        insertionOrderId: "io-SRC-1",
        displayName: "Q2 IO (Copy)",
        dry_run: true,
      } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.expectedPostState?.displayName).toBe("Q2 IO (Copy)");
  });

  it("dry_run projects a DRAFT copy for line items (DV360 forces DRAFT)", async () => {
    svc.getEntity.mockResolvedValue({
      lineItemId: "li-SRC-1",
      displayName: "Source LI",
      entityStatus: "ENTITY_STATUS_ACTIVE",
    });

    const result = await duplicateEntityLogic(
      {
        entityType: "lineItem",
        advertiserId: "adv-1",
        lineItemId: "li-SRC-1",
        dry_run: true,
      } as any,
      ctx,
      sdk
    );

    expect(svc.getEntity).toHaveBeenCalledWith(
      "lineItem",
      { advertiserId: "adv-1", lineItemId: "li-SRC-1" },
      ctx
    );
    // ENTITY_STATUS_DRAFT canonicalizes to "unknown".
    expect(result.dryRun?.expectedPostState?.status).toEqual({
      canonical: "unknown",
      platformRaw: "ENTITY_STATUS_DRAFT",
    });
    expect(result.dispatchedCapability).toEqual({
      operation: "duplicate",
      canonicalEntityKind: "line_item",
    });
  });

  it("execute re-reads the created copy by its new ID into after (no before)", async () => {
    const result = await duplicateEntityLogic(
      { entityType: "insertionOrder", advertiserId: "adv-1", insertionOrderId: "io-SRC-1" } as any,
      ctx,
      sdk
    );
    expect(svc.duplicateEntity).toHaveBeenCalledOnce();
    expect(result.after?.status.platformRaw).toBe("ENTITY_STATUS_DRAFT");
    expect(result.after?.platformEntityId).toBe("io-COPY-1");
    expect((result as any).before).toBeUndefined();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = duplicateEntityResponseFormatter({
      duplicatedEntity: {},
      sourceEntityId: "io-SRC-1",
      entityType: "insertionOrder",
      timestamp: "2026-06-02T00:00:00.000Z",
      dispatchedCapability: { operation: "duplicate", canonicalEntityKind: "insertion_order" },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedStateSource: "server_symbolic_apply",
      } as any,
    });
    expect(content[0].text).toContain(
      "Preview complete. No changes were sent.\nPreviewed: duplicating insertionOrder."
    );
    expect(content[0].text).toContain("Outcome: would succeed.");
    expect(content[0].text).not.toContain("duplicated successfully");
  });

  it("execute passes the source line item ID through to the service", async () => {
    svc.duplicateEntity.mockResolvedValue({
      lineItemId: "li-COPY-1",
      displayName: "Copy of Source LI",
      entityStatus: "ENTITY_STATUS_DRAFT",
    });
    const result = await duplicateEntityLogic(
      { entityType: "lineItem", advertiserId: "adv-1", lineItemId: "li-SRC-1" } as any,
      ctx,
      sdk
    );
    expect(svc.duplicateEntity).toHaveBeenCalledWith(
      "lineItem",
      { advertiserId: "adv-1", lineItemId: "li-SRC-1" },
      undefined,
      ctx
    );
    expect(result.after?.platformEntityId).toBe("li-COPY-1");
  });
});

describe("DuplicateEntityInputSchema", () => {
  it("advertises every parameter on the wire (flat object, not a top-level union)", () => {
    // A top-level discriminatedUnion is emitted to MCP clients as
    // `{"type":"object","properties":{}}` — zero parameters.
    const shape = extractZodShape(DuplicateEntityInputSchema) as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(
      [
        "advertiserId",
        "displayName",
        "dry_run",
        "entityType",
        "insertionOrderId",
        "lineItemId",
      ].sort()
    );
  });

  it("requires the source ID that matches entityType", () => {
    expect(
      DuplicateEntityInputSchema.safeParse({
        entityType: "lineItem",
        advertiserId: "adv-1",
        insertionOrderId: "io-1",
      }).success
    ).toBe(false);
    expect(
      DuplicateEntityInputSchema.safeParse({
        entityType: "insertionOrder",
        advertiserId: "adv-1",
        insertionOrderId: "io-1",
      }).success
    ).toBe(true);
  });

  it("rejects entity types that cannot be duplicated", () => {
    expect(
      DuplicateEntityInputSchema.safeParse({
        entityType: "campaign",
        advertiserId: "adv-1",
        campaignId: "c-1",
      }).success
    ).toBe(false);
  });
});
