import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/services/session-services.js", () => ({
  sessionServiceStore: {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    getAuthContext: vi.fn(),
  },
}));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    resolveSessionServicesFromStore: vi.fn(),
  };
});

import { resolveSessionServicesFromStore } from "@cesteral/shared";
const mockResolveSession = vi.mocked(resolveSessionServicesFromStore);

import {
  duplicateEntityLogic,
  duplicateEntityResponseFormatter,
  duplicateEntityTool,
} from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const SOURCE_CAMPAIGN = {
  campaign_id: "1800000000000001",
  campaign_name: "Summer",
  status: "CAMPAIGN_STATUS_ENABLE",
  objective_type: "TRAFFIC",
  budget: 100,
  budget_mode: "BUDGET_MODE_DAY",
  created_time: "2026-01-01 00:00:00",
};

describe("tiktok_duplicate_entity (campaign copy task)", () => {
  let svc: {
    duplicateEntity: ReturnType<typeof vi.fn>;
    getEntity: ReturnType<typeof vi.fn>;
    getAccountCurrency: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      duplicateEntity: vi.fn(),
      getEntity: vi.fn(async () => SOURCE_CAMPAIGN),
      getAccountCurrency: vi.fn(async () => "USD"),
    };
    mockResolveSession.mockReturnValue({ tiktokService: svc, boundAdvertiserId: "adv-1" } as any);
  });

  it.each(["adGroup", "ad"])("%s: execute refuses, calls nothing upstream", async (entityType) => {
    await expect(
      duplicateEntityLogic(
        { entityType, advertiserId: "adv-1", entityId: "x-SRC-1" } as any,
        ctx,
        sdk
      )
    ).rejects.toMatchObject({ code: -32600, message: expect.stringContaining("campaigns only") });
    expect(svc.duplicateEntity).not.toHaveBeenCalled();
    expect(svc.getEntity).not.toHaveBeenCalled();
  });

  it("adGroup: dry_run also refuses rather than predicting a success that cannot happen", async () => {
    await expect(
      duplicateEntityLogic(
        { entityType: "adGroup", advertiserId: "adv-1", entityId: "ag-1", dry_run: true } as any,
        ctx,
        sdk
      )
    ).rejects.toMatchObject({ code: -32600 });
    expect(svc.getEntity).not.toHaveBeenCalled();
  });

  it("campaign dry_run projects a disabled copy from the source and creates nothing", async () => {
    const out = await duplicateEntityLogic(
      { entityType: "campaign", advertiserId: "adv-1", entityId: "c-1", dry_run: true } as any,
      ctx,
      sdk
    );
    expect(svc.duplicateEntity).not.toHaveBeenCalled();
    expect(svc.getEntity).toHaveBeenCalledWith("campaign", "c-1", ctx);
    expect(out.dispatchedCapability).toEqual({
      operation: "duplicate",
      canonicalEntityKind: "campaign",
    });
    expect(out.dryRun).toMatchObject({
      wouldSucceed: true,
      validationSource: "symbolic",
      expectedStateSource: "server_symbolic_apply",
    });
    const post = out.dryRun!.expectedPostState!;
    expect(post.platformEntityId).toBe("");
    expect(post.displayName).toBe("COPIED_Summer");
    expect(post.status.canonical).toBe("paused");
    expect(post.budget.daily).toEqual({ amountMinor: 10000, currency: "USD" });
  });

  it("campaign dry_run applies options.campaign_name / budget and still forces disabled", async () => {
    const out = await duplicateEntityLogic(
      {
        entityType: "campaign",
        advertiserId: "adv-1",
        entityId: "c-1",
        dry_run: true,
        options: { campaign_name: "Winter", budget: 250, operation_status: "ENABLE" },
      } as any,
      ctx,
      sdk
    );
    const post = out.dryRun!.expectedPostState!;
    expect(post.displayName).toBe("Winter");
    expect(post.budget.daily?.amountMinor).toBe(25000);
    expect(post.status.canonical).toBe("paused");
  });

  it("campaign dry_run reports an unsupported objective and a bad option as would-FAIL", async () => {
    svc.getEntity.mockResolvedValue({ ...SOURCE_CAMPAIGN, objective_type: "RF_REACH" });
    const out = await duplicateEntityLogic(
      {
        entityType: "campaign",
        advertiserId: "adv-1",
        entityId: "c-1",
        dry_run: true,
        options: { adgroup_list: [] },
      } as any,
      ctx,
      sdk
    );
    expect(out.dryRun!.wouldSucceed).toBe(false);
    expect(out.dryRun!.validationErrors.map((e) => e.code).sort()).toEqual([
      "UNSUPPORTED_COPY_OPTION",
      "UNSUPPORTED_OBJECTIVE",
    ]);
  });

  it("campaign execute calls the service and normalizes `after` from the copy", async () => {
    svc.duplicateEntity.mockResolvedValue({
      campaign: {
        campaign_id: "1800000000000099",
        campaign_name: "COPIED_Summer",
        status: "CAMPAIGN_STATUS_DISABLE",
        budget: 100,
        budget_mode: "BUDGET_MODE_DAY",
      },
      copy: {
        taskId: "t-1",
        taskStatus: "SUCCESS",
        totalAdCount: 2,
        successAdCount: 2,
        warnings: [],
      },
    });
    mockResolveSession.mockReturnValue({ tiktokService: svc, boundAdvertiserId: "adv-1" } as any);
    const out = await duplicateEntityLogic(
      {
        entityType: "campaign",
        advertiserId: "adv-1",
        entityId: "c-1",
        options: { budget: 100 },
      } as any,
      ctx,
      sdk
    );
    expect(svc.duplicateEntity).toHaveBeenCalledWith(
      "campaign",
      "c-1",
      { budget: 100 },
      ctx,
      expect.objectContaining({ intervalMs: expect.any(Number), maxAttempts: expect.any(Number) })
    );
    expect(out.after?.platformEntityId).toBe("1800000000000099");
    expect(out.after?.status.canonical).toBe("paused");
    expect(out.newEntity.campaign_id).toBe("1800000000000099");
  });

  it("campaign execute rejects another advertiser than the session's", async () => {
    await expect(
      duplicateEntityLogic(
        { entityType: "campaign", advertiserId: "adv-2", entityId: "c-1" } as any,
        ctx,
        sdk
      )
    ).rejects.toThrow();
    expect(svc.duplicateEntity).not.toHaveBeenCalled();
  });

  it("declares only the campaign kind, matching what can be copied", () => {
    expect(duplicateEntityTool.annotations.cesteral.entityKinds).toEqual(["campaign"]);
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = duplicateEntityResponseFormatter({
      newEntity: {},
      sourceEntityId: "camp-SRC-1",
      entityType: "campaign",
      timestamp: "2026-06-02T00:00:00.000Z",
      dispatchedCapability: { operation: "duplicate", canonicalEntityKind: "campaign" },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedStateSource: "server_symbolic_apply",
      } as any,
    });
    expect(content[0].text).toContain("Dry run: duplicating campaign would succeed");
    expect(content[0].text).not.toContain("duplicated successfully");
  });

  it("formatter lists ad group warnings after a copy", () => {
    const content = duplicateEntityResponseFormatter({
      newEntity: { campaign_id: "1800000000000099" },
      copy: {
        taskId: "t",
        taskStatus: "SUCCESS",
        totalAdCount: 2,
        successAdCount: 1,
        warnings: ["AG: only 1 of 2 ads were copied"],
      },
      sourceEntityId: "c-1",
      entityType: "campaign",
      timestamp: "2026-06-02T00:00:00.000Z",
      dispatchedCapability: { operation: "duplicate", canonicalEntityKind: "campaign" },
    });
    expect(content[0].text).toContain("duplicated successfully (the copy is disabled)");
    expect(content[0].text).toContain("AG: only 1 of 2 ads were copied");
  });
});
