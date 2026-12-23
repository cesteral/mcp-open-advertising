// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Microsoft Ads pins one account per session (the `CustomerAccountId` header,
 * sent on every upstream request), while many tools take their own `accountId`
 * (or a body `AccountId`). A call naming another account is refused before any
 * upstream request, as a refusal (mcp-open-advertising#446). The per-call
 * `X-Cesteral-Allowed-Accounts` allowlist applies on top.
 *
 * Real tool logic over real session services; only `fetch` is stubbed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { createRequestContext, runWithRequestContext } from "@cesteral/shared";
import { writeOutcomeOf } from "@cesteral/shared";
import { getEntityLogic } from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import { listEntitiesLogic } from "../../src/mcp-server/tools/definitions/list-entities.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { deleteEntityLogic } from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { bulkUpdateStatusLogic } from "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { manageAdExtensionsLogic } from "../../src/mcp-server/tools/definitions/manage-ad-extensions.tool.js";
import { submitReportLogic } from "../../src/mcp-server/tools/definitions/submit-report.tool.js";
import { getReportLogic } from "../../src/mcp-server/tools/definitions/get-report.tool.js";
import { getReportBreakdownsLogic } from "../../src/mcp-server/tools/definitions/get-report-breakdowns.tool.js";
import { productionTools } from "../../src/mcp-server/tools/definitions/index.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  TEST_CREDENTIALS,
  type FetchStub,
  type WireSession,
} from "../testkit/wire.js";

const ctx = { requestId: "scope-req" } as any;
const BOUND = TEST_CREDENTIALS.accountId; // "900"
const OTHER = "901";

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub();
  session = await createWireSession();
  stub.requests.length = 0;
  sdk = acceptingSdkContext(session.sessionId);
});
afterEach(() => {
  session.dispose();
  stub.restore();
});

/** One call per tool that takes an account in its body, naming OTHER. */
const MISMATCHED: Record<string, () => Promise<unknown>> = {
  msads_get_entity: () =>
    getEntityLogic({ entityType: "campaign", entityId: "1", accountId: OTHER } as any, ctx, sdk),
  "msads_get_entity additionalParams": () =>
    getEntityLogic(
      {
        entityType: "adGroup",
        entityId: "1",
        campaignId: "2",
        additionalParams: { AccountId: OTHER },
      } as any,
      ctx,
      sdk
    ),
  msads_list_entities: () =>
    listEntitiesLogic({ entityType: "campaign", accountId: OTHER } as any, ctx, sdk),
  msads_update_entity: () =>
    updateEntityLogic(
      { entityType: "campaign", entityId: "1", accountId: OTHER, data: {}, dry_run: false } as any,
      ctx,
      sdk
    ),
  msads_duplicate_entity: () =>
    duplicateEntityLogic(
      { entityType: "campaign", entityId: "1", accountId: OTHER, dry_run: false } as any,
      ctx,
      sdk
    ),
  msads_bulk_create_entities: () =>
    bulkCreateEntitiesLogic(
      { entityType: "campaign", accountId: OTHER, items: [{}], dry_run: false } as any,
      ctx,
      sdk
    ),
  msads_bulk_update_entities: () =>
    bulkUpdateEntitiesLogic(
      { entityType: "campaign", accountId: OTHER, items: [{ Id: 1 }], dry_run: false } as any,
      ctx,
      sdk
    ),
  msads_bulk_update_status: () =>
    bulkUpdateStatusLogic(
      {
        entityType: "campaign",
        accountId: OTHER,
        entityIds: ["1"],
        status: "Paused",
        dry_run: false,
      } as any,
      ctx,
      sdk
    ),
  msads_submit_report: () =>
    submitReportLogic(
      { reportType: "CampaignPerformanceReportRequest", accountId: OTHER, dry_run: false } as any,
      ctx,
      sdk
    ),
  msads_get_report: () =>
    getReportLogic(
      { reportType: "CampaignPerformanceReportRequest", accountId: OTHER } as any,
      ctx,
      sdk
    ),
  msads_get_report_breakdowns: () =>
    getReportBreakdownsLogic(
      { reportType: "CampaignPerformanceReportRequest", accountId: OTHER } as any,
      ctx,
      sdk
    ),
  // Free-form payloads that carry the body AccountId.
  msads_create_entity: () =>
    createEntityLogic(
      {
        entityType: "campaign",
        data: { AccountId: Number(OTHER), Campaigns: [{}] },
        dry_run: false,
      } as any,
      ctx,
      sdk
    ),
  msads_delete_entity: () =>
    deleteEntityLogic(
      {
        entityType: "campaign",
        entityIds: ["1"],
        additionalParams: { AccountId: Number(OTHER) },
        dry_run: false,
      } as any,
      ctx,
      sdk
    ),
  msads_manage_ad_extensions: () =>
    manageAdExtensionsLogic(
      { operation: "setAssociations", data: { AccountId: Number(OTHER) }, dry_run: false } as any,
      ctx,
      sdk
    ),
};

describe("a msads tool naming another account than the CustomerAccountId header", () => {
  for (const [tool, call] of Object.entries(MISMATCHED)) {
    it(`${tool} is refused before any upstream request`, async () => {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect((err as McpError).message).toContain(`'${OTHER}'`);
      expect((err as McpError).message).toContain(`'${BOUND}'`);
      expect(stub.requests).toHaveLength(0);
    });
  }

  it("states a refusal as the write outcome, not unknown", async () => {
    const err = await MISMATCHED.msads_update_entity!().catch((e: unknown) => e);
    expect(writeOutcomeOf(err)?.state).toBe("refused");
  });

  it("covers every tool whose input schema takes an account", () => {
    const takesAccount = productionTools
      .filter((t) => {
        const shape = (t.inputSchema as { shape?: Record<string, unknown> }).shape ?? {};
        return "accountId" in shape;
      })
      .map((t) => t.name);
    // msads_create_report_schedule always refuses (Microsoft Ads has no report
    // schedules) before it reads the account, so it needs no scope check.
    // msads_get_pacing_status only does arithmetic on the numbers it is given and
    // echoes the id; it makes no upstream request, so there is nothing to scope.
    const exempt = new Set(["msads_create_report_schedule", "msads_get_pacing_status"]);
    const uncovered = takesAccount.filter((n) => !(n in MISMATCHED) && !exempt.has(n));
    expect(uncovered).toEqual([]);
  });
});

describe("the X-Cesteral-Allowed-Accounts allowlist on msads", () => {
  function withAllowed<T>(allowed: string[] | undefined, fn: () => Promise<T>): Promise<T> {
    const reqCtx = createRequestContext("test");
    reqCtx.allowedAccounts = allowed;
    return runWithRequestContext(reqCtx, fn);
  }
  const call = () =>
    getEntityLogic({ entityType: "campaign", entityId: "1", accountId: BOUND } as any, ctx, sdk);

  it("refuses a call outside the allowlist, sending nothing", async () => {
    const err = await withAllowed(["777"], call).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(stub.requests).toHaveLength(0);
  });

  it("refuses everything when the header was empty or malformed", async () => {
    const err = await withAllowed([], call).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).message).toMatch(/empty or malformed/);
    expect(stub.requests).toHaveLength(0);
  });

  it("passes the scope check when the account is on the list or the header is absent", async () => {
    for (const allowed of [[BOUND], undefined]) {
      const err = await withAllowed(allowed, call).catch((e: unknown) => e);
      // Past the scope check the call proceeds to the (unrouted) upstream read, so
      // whatever it fails with, it is not a scope refusal.
      expect((err as Error | undefined)?.message ?? "").not.toMatch(
        /does not match|permits|empty or malformed/
      );
    }
  });
});
