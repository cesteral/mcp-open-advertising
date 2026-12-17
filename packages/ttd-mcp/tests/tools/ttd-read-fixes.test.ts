// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/** Regressions found by a read-only run against TTD on 2026-12-07. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const ttdService = { graphqlQuery: vi.fn() };
const ttdReportingService = { listReportSchedules: vi.fn() };
vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => ({ ttdService, ttdReportingService }),
}));

import {
  GetReportExecutionsOutputSchema,
  getReportExecutionsLogic,
} from "../../src/mcp-server/tools/definitions/get-report-executions.tool.js";
import { listReportSchedulesLogic } from "../../src/mcp-server/tools/definitions/list-report-schedules.tool.js";
import { buildTtdSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";
import { resolveTtdDispatchedCapability } from "../../src/mcp-server/tools/utils/dry-run.js";

const ctx = { requestId: "r" } as any;

beforeEach(() => vi.resetAllMocks());

describe("ttd_list_report_schedules paging", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ ReportScheduleId: i + 1 }));

  it("offers the next page after a full page, though TTD sends no total", async () => {
    ttdReportingService.listReportSchedules.mockResolvedValue({ Result: rows(2), ResultCount: 2 });
    const result = await listReportSchedulesLogic({ pageSize: 2, pageStartIndex: 4 }, ctx);
    expect(result.pagination).toMatchObject({ hasMore: true, nextCursor: "6" });
  });

  it("stops after a short page", async () => {
    ttdReportingService.listReportSchedules.mockResolvedValue({ Result: rows(1), ResultCount: 1 });
    const result = await listReportSchedulesLogic({ pageSize: 2, pageStartIndex: 0 }, ctx);
    expect(result.pagination).toMatchObject({ hasMore: false, nextCursor: null });
  });
});

describe("ttd_get_report_executions list mode", () => {
  const empty = {
    data: {
      myReportsReportSchedules: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  };

  it("returns a valid result for an empty page with a null cursor", async () => {
    ttdService.graphqlQuery.mockResolvedValue(empty);
    const result = await getReportExecutionsLogic({}, ctx);
    expect(GetReportExecutionsOutputSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    ["2026-12-01", "2026-12-01T00:00:00Z"],
    ["2026-12-01T09:30:00Z", "2026-12-01T09:30:00Z"],
  ])("sends %s as the DateTime %s", async (given, sent) => {
    ttdService.graphqlQuery.mockResolvedValue(empty);
    await getReportExecutionsLogic({ lastStatusChangeAfter: given }, ctx);
    expect(ttdService.graphqlQuery.mock.calls[0]![1].where).toEqual({
      executions: { some: { lastStatusChangeDate: { gte: sent } } },
    });
  });
});

describe("buildTtdSnapshot", () => {
  const status = (entityType: string, entity: Record<string, unknown>) =>
    buildTtdSnapshot(entityType, "id1", entity, {})!.status.canonical;

  it("reads a campaign's flight from StartDate / EndDate, which are zoneless UTC", () => {
    const snapshot = buildTtdSnapshot(
      "campaign",
      "c1",
      { StartDate: "2026-11-15T22:00:00", EndDate: "2026-11-30T22:00:00" },
      {}
    );
    expect(snapshot!.schedule).toEqual({
      startAt: "2026-11-15T22:00:00Z",
      endAt: "2026-11-30T22:00:00Z",
    });
  });

  it("reports a disabled ad group as paused", () => {
    expect(status("adGroup", { Availability: "Available", IsEnabled: false })).toBe("paused");
    expect(status("adGroup", { Availability: "Available", IsEnabled: true })).toBe("active");
    expect(status("adGroup", { Availability: "Archived", IsEnabled: false })).toBe("archived");
  });

  it("projects a pause by IsEnabled onto the expected state", () => {
    const snapshot = buildTtdSnapshot(
      "adGroup",
      "a1",
      { Availability: "Available", IsEnabled: true },
      { IsEnabled: false }
    );
    expect(snapshot!.status.canonical).toBe("paused");
  });
});

describe("resolveTtdDispatchedCapability", () => {
  it.each([
    ["adGroup", { IsEnabled: false }, "pause"],
    ["adGroup", { IsEnabled: true }, "resume"],
    ["adGroup", { IsEnabled: false, Availability: "Available" }, "pause"],
    ["adGroup", { IsEnabled: true, Availability: "Paused" }, "pause"],
    ["adGroup", { IsEnabled: false, Availability: "Archived" }, "update_status"],
    ["campaign", { IsEnabled: false }, "update"],
  ])("%s %o is %s", (entityType, data, operation) => {
    expect(resolveTtdDispatchedCapability(entityType, data).operation).toBe(operation);
  });
});
