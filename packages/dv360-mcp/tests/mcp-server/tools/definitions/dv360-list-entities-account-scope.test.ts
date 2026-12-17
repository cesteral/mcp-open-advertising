import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  McpError,
  JsonRpcErrorCode,
  createRequestContext,
  runWithRequestContext,
} from "@cesteral/shared";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { listEntitiesLogic } from "../../../../src/mcp-server/tools/definitions/list-entities.tool.js";

const ctx = { requestId: "req-1", timestamp: new Date().toISOString(), operation: "test" } as any;
const sdk = { sessionId: "s-1" } as any;

function withAllowed<T>(allowed: string[] | undefined, fn: () => Promise<T>): Promise<T> {
  const reqCtx = createRequestContext("test");
  reqCtx.allowedAccounts = allowed;
  return runWithRequestContext(reqCtx, fn);
}

// Entity types that DV360 lists by partner, so a listing spans every advertiser
// of that partner (or, for `partner`, the partners themselves).
const PARTNER_WIDE: Array<[string, Record<string, string>]> = [
  ["partner", {}],
  ["advertiser", { partnerId: "p-1" }],
  ["customBiddingAlgorithm", { partnerId: "p-1" }],
  ["inventorySource", { partnerId: "p-1" }],
  ["inventorySourceGroup", { partnerId: "p-1" }],
];

describe("dv360_list_entities on an advertiser-restricted connection", () => {
  let listEntities: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listEntities = vi.fn().mockResolvedValue({ entities: [{ displayName: "x" }] });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { listEntities } });
  });

  it.each(PARTNER_WIDE)("refuses partner-wide %s before calling DV360", async (entityType, ids) => {
    const err = await withAllowed(["adv-1"], () =>
      listEntitiesLogic({ entityType, ...ids } as any, ctx, sdk)
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err as McpError).message).toMatch(/x-cesteral-allowed-accounts/i);
    expect((err as McpError).message).toContain(entityType);
    expect(listEntities).not.toHaveBeenCalled();
  });

  it("refuses an advertiser-scoped listing of a type that also accepts a partner when partnerId is sent", async () => {
    const err = await withAllowed(["adv-1"], () =>
      listEntitiesLogic(
        { entityType: "inventorySource", partnerId: "p-1", advertiserId: "adv-1" } as any,
        ctx,
        sdk
      )
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(listEntities).not.toHaveBeenCalled();
  });

  it("allows an advertiser-scoped listing for an allowed advertiser", async () => {
    const result = await withAllowed(["adv-1"], () =>
      listEntitiesLogic({ entityType: "campaign", advertiserId: "adv-1" } as any, ctx, sdk)
    );
    expect(result.entities).toHaveLength(1);
    expect(listEntities).toHaveBeenCalledOnce();
  });

  it("allows inventorySource listed by an allowed advertiserId", async () => {
    await withAllowed(["adv-1"], () =>
      listEntitiesLogic({ entityType: "inventorySource", advertiserId: "adv-1" } as any, ctx, sdk)
    );
    expect(listEntities).toHaveBeenCalledOnce();
  });

  it("refuses an advertiser that is not on the allowlist", async () => {
    const err = await withAllowed(["adv-1"], () =>
      listEntitiesLogic({ entityType: "campaign", advertiserId: "adv-2" } as any, ctx, sdk)
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(listEntities).not.toHaveBeenCalled();
  });
});

describe("dv360_list_entities on an unrestricted connection", () => {
  let listEntities: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listEntities = vi.fn().mockResolvedValue({ entities: [] });
    mockResolveSessionServices.mockReturnValue({ dv360Service: { listEntities } });
  });

  it.each(PARTNER_WIDE)("still lists partner-wide %s", async (entityType, ids) => {
    await withAllowed(undefined, () => listEntitiesLogic({ entityType, ...ids } as any, ctx, sdk));
    expect(listEntities).toHaveBeenCalledOnce();
  });

  it("still lists partner-wide types with no request context at all", async () => {
    await listEntitiesLogic({ entityType: "partner" } as any, ctx, sdk);
    expect(listEntities).toHaveBeenCalledOnce();
  });
});
