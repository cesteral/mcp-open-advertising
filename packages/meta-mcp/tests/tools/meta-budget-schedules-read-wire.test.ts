// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listBudgetSchedulesLogic,
  listBudgetSchedulesResponseFormatter,
  listBudgetSchedulesTool,
} from "../../src/mcp-server/tools/definitions/list-budget-schedules.tool.js";
import {
  manageBudgetScheduleLogic,
  manageBudgetScheduleTool,
} from "../../src/mcp-server/tools/definitions/manage-budget-schedule.tool.js";
import {
  createWireSession,
  installFetchStub,
  GRAPH_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const context = { requestId: "wire", timestamp: new Date().toISOString() } as any;
const SCHEDULES = /\/123456789\/budget_schedules$/;
const FIELDS = "id,budget_value,budget_value_type,recurrence_type,time_start,time_end";

let stub: FetchStub;
let session: WireSession;

beforeEach(async () => {
  stub = installFetchStub();
  session = await createWireSession();
});
afterEach(() => {
  session.dispose();
  stub.restore();
});

const sdk = () => ({ sessionId: session.sessionId }) as any;
const sent = () => stub.to(GRAPH_HOST).filter((r) => !r.path.endsWith("/me"));

/** Graph answers with the requested fields only. */
function edge(rows: Record<string, unknown>[], paging?: unknown) {
  stub.route({
    method: "GET",
    host: GRAPH_HOST,
    path: SCHEDULES,
    response: (req: WireRequest) => {
      const asked = new Set((req.query.fields ?? "").split(","));
      return {
        data: rows.map((row) =>
          Object.fromEntries(Object.entries(row).filter(([k]) => asked.has(k)))
        ),
        ...(paging ? { paging } : {}),
      };
    },
  });
}

async function list(input: Record<string, unknown> = {}) {
  const parsed = listBudgetSchedulesTool.inputSchema.parse({ campaignId: "123456789", ...input });
  const result = await listBudgetSchedulesLogic(parsed, context, sdk());
  expect(listBudgetSchedulesTool.outputSchema.safeParse(result).success).toBe(true);
  const content = listBudgetSchedulesResponseFormatter(result, parsed) as Array<{ text: string }>;
  return { result, text: content[0]!.text };
}

// basis: facebook-business-sdk-codegen api_specs Campaign.json (GET budget_schedules, returns
// HighDemandPeriod) and HighDemandPeriod.json (fields), the commit in fixtures/graph-spec.json;
// https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/ad-campaign-group/budget_schedules
describe("meta_list_budget_schedules on the wire", () => {
  const absolute = {
    id: "1",
    budget_value: 5000,
    budget_value_type: "ABSOLUTE",
    time_start: "2026-01-02T00:00:00+0000",
    time_end: "2026-01-03T00:00:00+0000",
  };

  it("reads the campaign's budget_schedules edge with the named fields, and only reads", async () => {
    edge([absolute, { ...absolute, id: "2", budget_value: 2, budget_value_type: "MULTIPLIER" }]);
    const { result, text } = await list();

    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.method).toBe("GET");
    expect(sent()[0]!.query).toEqual({ fields: FIELDS });
    expect(stub.requests.every((r) => r.method === "GET")).toBe(true);
    expect(result.schedules).toHaveLength(2);
    expect(result.schedules[0]).toEqual(absolute);
    expect(text).toContain("ABSOLUTE 5000 (as Meta returned it; unit not stated");
    expect(text).toContain("MULTIPLIER 2 (a multiplier, not an amount)");
    expect(text).toContain("2026-01-02T00:00:00+0000 to 2026-01-03T00:00:00+0000");
  });

  it("passes limit and after, and returns the next cursor before the JSON", async () => {
    edge([absolute], { cursors: { after: "B" }, next: "https://next" });
    const { result, text } = await list({ limit: 1, after: "A" });

    expect(sent()[0]!.query).toEqual({ fields: FIELDS, limit: "1", after: "A" });
    expect(result.pagination.nextCursor).toBe("B");
    expect(text.indexOf('after: "B"')).toBeGreaterThan(-1);
    expect(text.indexOf('after: "B"')).toBeLessThan(text.indexOf("["));
  });

  it("takes no fields and only a whole limit", async () => {
    edge([]);
    await list({ fields: ["weekly_schedule"] });
    expect(sent()[0]!.query).toEqual({ fields: FIELDS });
    const parses = (input: Record<string, unknown>) =>
      listBudgetSchedulesTool.inputSchema.safeParse(input).success;
    expect(parses({ campaignId: "123456789", limit: 1.5 })).toBe(false);
    expect(parses({ campaignId: "" })).toBe(false);
  });

  it("says when Meta returns no schedule", async () => {
    edge([]);
    const { result, text } = await list();
    expect(result.schedules).toEqual([]);
    expect(text).toContain("Meta returned no budget schedule for campaign 123456789");
  });

  it("does not call an empty later page a campaign without schedules", async () => {
    edge([]);
    const { text } = await list({ after: "A" });
    expect(text).toContain("No budget schedule on this page");
    expect(text).not.toContain("Meta returned no budget schedule");
  });

  it.each([{}, { data: null }, { data: { id: "1" } }, null])(
    "treats a reply without a data array as an error: %j",
    async (response) => {
      stub.route({ host: GRAPH_HOST, path: SCHEDULES, response: () => response });
      await expect(list()).rejects.toThrow(/no data array/);
    }
  );

  it("surfaces a Graph error", async () => {
    stub.route({
      host: GRAPH_HOST,
      path: SCHEDULES,
      status: 403,
      response: { error: { code: 200, message: "Permissions error" } },
    });
    await expect(list()).rejects.toThrow(/Permissions error/);
    expect(stub.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("keeps partial and unknown values as sent, and defaults nothing", async () => {
    stub.route({
      host: GRAPH_HOST,
      path: SCHEDULES,
      response: {
        data: [{ id: "1", budget_value: 7 }, { budget_value_type: "NEW", extra: true }, null],
      },
    });
    const { result, text } = await list();
    expect(result.schedules).toEqual([
      { id: "1", budget_value: 7 },
      { budget_value_type: "NEW", extra: true },
      {},
    ]);
    expect(text).toContain("type not reported 7");
    expect(text).toContain("NEW value not reported");
    expect(text).toContain("start not reported to end not reported");
  });

  it("says more may exist when Meta links a next page without a cursor", async () => {
    edge([absolute], { next: "https://next" });
    const { result, text } = await list();
    expect(result.pagination).toMatchObject({ hasMore: true, nextCursor: null });
    expect(text).toContain("More results may exist");
  });

  it("is annotated as a read", () => {
    expect(listBudgetSchedulesTool.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
      idempotentHint: true,
      destructiveHint: false,
    });
  });
});

// basis: Campaign.json GET budget_schedules. The older tool's list operation sends no query.
describe("meta_manage_budget_schedule (list) is unchanged on the wire", () => {
  it("sends no parameters", async () => {
    stub.route({ host: GRAPH_HOST, path: SCHEDULES, response: { data: [] } });
    await manageBudgetScheduleLogic(
      manageBudgetScheduleTool.inputSchema.parse({ operation: "list", campaignId: "123456789" }),
      context,
      sdk()
    );
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.method).toBe("GET");
    expect(sent()[0]!.query).toEqual({});
  });
});
