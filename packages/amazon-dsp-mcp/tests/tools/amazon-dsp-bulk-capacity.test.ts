// Bulk capacity pre-check: a batch the package's real limiter cannot admit
// within its queue budget is refused BEFORE the confirmation prompt and BEFORE
// any upstream call; the dry-run predicts the same refusal.
//
// Uses the package's own `rateLimiter` (default config: amazon_dsp:* at
// 10/min, 120s queue budget) and a real AmazonDspService over a fake HTTP
// client, so the token pattern under test is the one the service really
// consumes. At 3 tokens per write, 9 writes fit in the budget (3 per window
// at t=0, 60s, 120s); a 10th would be admitted at 180s.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockResolveSessionServices, mockElicit } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
  mockElicit: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    elicitBidChangeConfirmation: mockElicit,
    elicitBulkStatusChangeConfirmation: mockElicit,
    elicitBulkDeleteConfirmation: mockElicit,
    elicitBulkMutationConfirmation: mockElicit,
  };
});

import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { rateLimiter } from "../../src/utils/platform.js";
import { AmazonDspService } from "../../src/services/amazon-dsp/amazon-dsp-service.js";
import { adjustBidsLogic } from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import { bulkUpdateStatusLogic } from "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { deleteEntityLogic } from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;
const PROFILE = "1234567890";
const ACCOUNT = "5550001112223";

const ITEM_KEY: Record<string, [string, string]> = {
  campaigns: ["campaign", "campaignId"],
  adGroups: ["adGroup", "adGroupId"],
  ads: ["ad", "adId"],
  targets: ["target", "targetId"],
  adAssociations: ["adAssociation", "adAssociationId"],
};

/**
 * Stand-in for the HTTP client's POST that answers like the Unified API
 * (unified-api-dsp.json): `query/*` → 200 `{ <resource>: [...] }` echoing the
 * id filter; writes → 207 `{ success: [{ index: 0, <item> }] }`.
 */
function unifiedPost(path: string, body: any): unknown {
  const [, , , action, resource] = path.split("/");
  const [itemKey, idField] = ITEM_KEY[resource] ?? ["item", "id"];
  if (action === "query") {
    const filter = Object.entries(body ?? {}).find(
      ([k]) => k.endsWith("IdFilter") && k !== "adProductFilter"
    );
    const ids = ((filter?.[1] as any)?.include ?? []) as string[];
    return { [resource]: ids.map((id) => ({ [idField]: id, bid: { baseBid: 1 } })) };
  }
  const item = (body?.[resource] ?? [])[0] ?? {};
  return { success: [{ index: 0, [itemKey]: { [idField]: "new-id", ...item } }], error: [] };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

type Case = {
  tool: string;
  run: (n: number, dryRun?: boolean) => Promise<any>;
  /** The dry run reads the batch with one query (#514). */
  dryRunReads?: boolean;
};

const cases: Case[] = [
  {
    tool: "amazon_dsp_adjust_bids",
    dryRunReads: true,
    run: (n, dry_run = false) =>
      adjustBidsLogic(
        {
          profileId: PROFILE,
          accountId: ACCOUNT,
          adjustments: ids(n).map((lineItemId) => ({ lineItemId, bidAmount: 1.5 })),
          dry_run,
        } as any,
        ctx,
        sdk
      ),
  },
  {
    tool: "amazon_dsp_bulk_update_status",
    dryRunReads: true,
    run: (n, dry_run = false) =>
      bulkUpdateStatusLogic(
        {
          entityType: "order",
          profileId: PROFILE,
          accountId: ACCOUNT,
          entityIds: ids(n),
          operationStatus: "PAUSED",
          dry_run,
        } as any,
        ctx,
        sdk
      ),
  },
  {
    tool: "amazon_dsp_delete_entity",
    run: (n, dry_run = false) =>
      deleteEntityLogic(
        {
          entityType: "target",
          profileId: PROFILE,
          accountId: ACCOUNT,
          entityIds: ids(n),
          dry_run,
        } as any,
        ctx,
        sdk
      ),
  },
  {
    tool: "amazon_dsp_bulk_update_entities",
    dryRunReads: true,
    run: (n, dry_run = false) =>
      bulkUpdateEntitiesLogic(
        {
          entityType: "order",
          profileId: PROFILE,
          accountId: ACCOUNT,
          items: ids(n).map((entityId) => ({ entityId, data: { name: "x" } })),
          dry_run,
        } as any,
        ctx,
        sdk
      ),
  },
  {
    tool: "amazon_dsp_bulk_create_entities",
    run: (n, dry_run = false) =>
      bulkCreateEntitiesLogic(
        {
          entityType: "order",
          profileId: PROFILE,
          accountId: ACCOUNT,
          items: ids(n).map((name) => ({ name })),
          dry_run,
        } as any,
        ctx,
        sdk
      ),
  },
];

describe("Amazon DSP bulk capacity pre-check", () => {
  let http: {
    get: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
  };
  const upstreamCalls = () => http.get.mock.calls.length + http.post.mock.calls.length;

  beforeEach(() => {
    vi.clearAllMocks();
    rateLimiter.clear();
    http = {
      get: vi.fn().mockResolvedValue({}),
      post: vi.fn().mockImplementation(unifiedPost),
    };
    mockResolveSessionServices.mockReturnValue({
      amazonDspService: new AmazonDspService(rateLimiter, http as any),
      boundProfileId: PROFILE,
    });
    mockElicit.mockResolvedValue(true);
  });

  afterEach(() => {
    rateLimiter.clear();
  });

  it("runs against the package's real default limiter config", () => {
    expect(rateLimiter.describeLimits()).toEqual([
      { pattern: "amazon_dsp:*", limit: 10, windowMs: 60_000, maxWaitMs: 120_000 },
    ]);
  });

  describe.each(cases)("$tool", ({ tool, run, dryRunReads }) => {
    it("refuses a batch that exceeds capacity with zero prompts and zero upstream calls", async () => {
      const err = await run(10).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.RateLimited);
      expect((err as McpError).data).toMatchObject({
        reason: "bulk_exceeds_capacity",
        itemCount: 10,
        itemsThatFit: 9,
      });
      expect((err as McpError).message).toContain(tool);
      expect(mockElicit).not.toHaveBeenCalled();
      expect(upstreamCalls()).toBe(0);
      // Nothing was reserved: the full window is still available.
      expect(rateLimiter.getRemainingTokens("amazon_dsp:write")).toBe(10);
    });

    it("lets a batch that fits proceed", async () => {
      const result = await run(3);
      expect(upstreamCalls()).toBeGreaterThanOrEqual(3);
      expect(result.dryRun).toBeUndefined();
    });

    it("refuses against the live window, not an empty one", async () => {
      await run(3); // 9 write tokens now held in the current window
      vi.clearAllMocks();
      http.get.mockResolvedValue({});
      http.post.mockImplementation(unifiedPost);
      mockElicit.mockResolvedValue(true);

      const err = (await run(7).catch((e: unknown) => e)) as McpError;
      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: "bulk_exceeds_capacity", itemsThatFit: 6 });
      expect(mockElicit).not.toHaveBeenCalled();
      expect(upstreamCalls()).toBe(0);
    });

    it("dry-run predicts the refusal with BULK_EXCEEDS_CAPACITY", async () => {
      const refused = await run(10, true);
      expect(refused.dryRun.wouldSucceed).toBe(false);
      const capacityError = refused.dryRun.validationErrors.find(
        (e: { code: string }) => e.code === "BULK_EXCEEDS_CAPACITY"
      );
      expect(capacityError?.message).toContain("9 item(s) fit");
      expect(upstreamCalls()).toBe(0);

      const fits = await run(3, true);
      expect(fits.dryRun.wouldSucceed).toBe(true);
      expect(fits.dryRun.validationErrors).toEqual([]);

      expect(mockElicit).not.toHaveBeenCalled();
      expect(upstreamCalls()).toBe(dryRunReads ? 1 : 0);
      expect(rateLimiter.getRemainingTokens("amazon_dsp:write")).toBe(10);
    });
  });
});
