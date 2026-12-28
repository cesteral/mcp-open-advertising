// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listPixelsLogic,
  listPixelsResponseFormatter,
  listPixelsTool,
} from "../../src/mcp-server/tools/definitions/list-pixels.tool.js";
import {
  listActivitiesLogic,
  listActivitiesResponseFormatter,
  listActivitiesTool,
} from "../../src/mcp-server/tools/definitions/list-activities.tool.js";
import {
  createWireSession,
  installFetchStub,
  GRAPH_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const context = { requestId: "wire", timestamp: new Date().toISOString() } as any;
const PIXELS = /\/act_123456789\/adspixels$/;
const ACTIVITIES = /\/act_123456789\/activities$/;
const DEFAULT_PIXEL_FIELDS =
  "id,name,creation_time,last_fired_time,is_unavailable,enable_automatic_matching,first_party_cookie_status";
const ACTIVITY_FIELDS =
  "event_time,event_type,translated_event_type,object_id,object_name,object_type,actor_id,actor_name,application_name,extra_data";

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
const textOf = (content: Array<{ text: string }>) => content[0]!.text;

/** Graph answers with the requested fields only. */
function edge(path: RegExp, rows: Record<string, unknown>[], paging?: unknown) {
  stub.route({
    method: "GET",
    host: GRAPH_HOST,
    path,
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

async function pixels(input: Record<string, unknown>) {
  const parsed = listPixelsTool.inputSchema.parse(input);
  const result = await listPixelsLogic(parsed, context, sdk());
  return { result, text: textOf(listPixelsResponseFormatter(result, parsed) as any) };
}

async function activities(input: Record<string, unknown>) {
  const parsed = listActivitiesTool.inputSchema.parse(input);
  const result = await listActivitiesLogic(parsed, context, sdk());
  return { result, text: textOf(listActivitiesResponseFormatter(result, parsed) as any) };
}

// basis: facebook-business-sdk-codegen api_specs AdAccount.json (GET adspixels, returns
// AdsPixel) and AdsPixel.json (fields), the commit in fixtures/graph-spec.json.
describe("meta_list_pixels on the wire", () => {
  it("reads the account's adspixels edge with the default fields", async () => {
    edge(PIXELS, [{ id: "1", name: "Site", last_fired_time: "2026-01-02T03:04:05+0000" }]);
    const { result, text } = await pixels({ adAccountId: "123456789" });

    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.method).toBe("GET");
    expect(sent()[0]!.query).toEqual({ fields: DEFAULT_PIXEL_FIELDS });
    expect(result.pixels).toHaveLength(1);
    expect(text).toContain("last fired 2026-01-02T03:04:05+0000");
    expect(text.match(/does not show that a campaign/g)).toHaveLength(1);
    expect(listPixelsTool.description).not.toMatch(/attribut/);
  });

  it("passes limit and after, and returns the next cursor before the JSON", async () => {
    edge(PIXELS, [{ id: "1" }], { cursors: { after: "B" }, next: "https://next" });
    const { result, text } = await pixels({
      adAccountId: "act_123456789",
      limit: 1,
      after: "A",
    });

    expect(sent()[0]!.query).toEqual({ fields: DEFAULT_PIXEL_FIELDS, limit: "1", after: "A" });
    expect(result.pagination.nextCursor).toBe("B");
    expect(text.indexOf('after: "B"')).toBeGreaterThan(-1);
    expect(text.indexOf('after: "B"')).toBeLessThan(text.indexOf("["));
  });

  it("takes no fields and only a whole limit", async () => {
    edge(PIXELS, []);
    await pixels({ adAccountId: "act_123456789", fields: ["code"] });
    expect(sent()[0]!.query).toEqual({ fields: DEFAULT_PIXEL_FIELDS });
    expect(
      listPixelsTool.inputSchema.safeParse({ adAccountId: "act_123456789", limit: 1.5 }).success
    ).toBe(false);
  });

  it("says when Meta reports no last_fired_time, without calling it never fired", async () => {
    edge(PIXELS, [{ id: "1", name: "Site", is_unavailable: false }]);
    const { text } = await pixels({ adAccountId: "act_123456789" });
    expect(text).toContain("no last_fired_time reported (not known to have fired)");
    expect(text).not.toMatch(/never/i);
    expect(text).not.toContain("unavailable:");
  });

  it("marks an unavailable pixel", async () => {
    edge(PIXELS, [{ id: "1", is_unavailable: true }]);
    const { text } = await pixels({ adAccountId: "act_123456789" });
    expect(text).toContain("unavailable");
  });

  it("says when the account has no pixel", async () => {
    edge(PIXELS, []);
    const { text } = await pixels({ adAccountId: "act_123456789" });
    expect(text).toContain("Meta returned no pixel for this ad account");
  });

  it.each([{}, { data: null }, { data: { id: "1" } }])(
    "treats a reply without a data array as an error: %j",
    async (response) => {
      stub.route({ host: GRAPH_HOST, path: PIXELS, response });
      await expect(pixels({ adAccountId: "act_123456789" })).rejects.toThrow(/no data array/);
    }
  );

  it("says more may exist when Meta links a next page without a cursor", async () => {
    edge(PIXELS, [{ id: "1" }], { next: "https://next" });
    const { result, text } = await pixels({ adAccountId: "act_123456789" });
    expect(result.pagination).toMatchObject({ hasMore: true, nextCursor: null });
    expect(text).toContain("More results may exist");
  });

  it("does not throw on a null row", async () => {
    stub.route({ host: GRAPH_HOST, path: PIXELS, response: { data: [null] } });
    const { result } = await pixels({ adAccountId: "act_123456789" });
    expect(result.pixels).toEqual([{}]);
    expect(listPixelsTool.outputSchema.safeParse(result).success).toBe(true);
  });

  it("surfaces a Graph error", async () => {
    stub.route({
      host: GRAPH_HOST,
      path: PIXELS,
      status: 403,
      response: { error: { code: 200, message: "Permissions error" } },
    });
    await expect(pixels({ adAccountId: "act_123456789" })).rejects.toThrow(/Permissions error/);
  });
});

// basis: codegen AdAccount.json (GET activities: since, until, category, oid, business_id,
// after, limit) and AdActivity.json (fields);
// https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/ad-campaign/activities
describe("meta_list_activities on the wire", () => {
  const row = {
    event_time: "2026-01-02T03:04:05+0000",
    event_type: "update_campaign_budget",
    actor_name: "A Person",
    object_id: "2",
    extra_data: '{"old_value":100,"new_value":200}',
  };

  it("sends an explicit seven-day window and states it", async () => {
    edge(ACTIVITIES, [row]);
    const before = Math.floor(Date.now() / 1000);
    const { result, text } = await activities({ adAccountId: "123456789" });

    const { query } = sent()[0]!;
    expect(sent()[0]!.method).toBe("GET");
    expect(Object.keys(query).sort()).toEqual(["fields", "since", "until"]);
    expect(query.fields).toBe(ACTIVITY_FIELDS);
    expect(Number(query.until) - Number(query.since)).toBe(7 * 86400);
    expect(Number(query.until)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(result.window.since)).toBe(Number(query.since) * 1000);
    expect(Date.parse(result.window.until)).toBe(Number(query.until) * 1000);
    expect(text).toContain(`from ${result.window.since} to ${result.window.until}`);
    expect(result.activities[0]!.extra_data).toEqual({ old_value: 100, new_value: 200 });
  });

  it("sends every filter under Graph's names", async () => {
    edge(ACTIVITIES, [], { cursors: { after: "B" }, next: "https://next" });
    const { result, text } = await activities({
      adAccountId: "act_123456789",
      since: "2026-01-01T00:00:00Z",
      until: "2026-02-01T01:00:00+01:00",
      category: "BUDGET",
      objectId: "2",
      businessId: "3",
      limit: 5,
      after: "A",
    });

    expect(sent()[0]!.query).toEqual({
      fields: ACTIVITY_FIELDS,
      since: "1767225600",
      until: "1769904000",
      category: "BUDGET",
      oid: "2",
      business_id: "3",
      limit: "5",
      after: "A",
    });
    expect(result.pagination.nextCursor).toBe("B");
    expect(text).toContain(
      `after: "B", category: "BUDGET", objectId: "2", businessId: "3", since: "${result.window.since}", until: "${result.window.until}"`
    );
    expect(text).not.toContain("No activity");
  });

  it("fills the missing end of a half-open window", async () => {
    edge(ACTIVITIES, []);
    await activities({ adAccountId: "act_123456789", until: "2026-01-08T00:00:00Z" });
    expect(sent()[0]!.query).toMatchObject({ since: "1767225600", until: "1767830400" });
  });

  it("reads an empty answer as no activity in that window", async () => {
    edge(ACTIVITIES, []);
    const { text } = await activities({
      adAccountId: "act_123456789",
      since: "2026-01-01T00:00:00Z",
      until: "2026-01-02T00:00:00Z",
    });
    expect(text).toContain("No activity returned in that window");
    expect(text).toContain("Meta may need businessId");
  });

  it("does not suggest businessId when it was given", async () => {
    edge(ACTIVITIES, []);
    const { text } = await activities({ adAccountId: "act_123456789", businessId: "3" });
    expect(text).not.toContain("may need businessId");
  });

  it.each([{}, { data: null }, { data: "x" }])(
    "treats a reply without a data array as an error: %j",
    async (response) => {
      stub.route({ host: GRAPH_HOST, path: ACTIVITIES, response });
      await expect(activities({ adAccountId: "act_123456789" })).rejects.toThrow(/no data array/);
    }
  );

  it("says more may exist when Meta links a next page without a cursor", async () => {
    edge(ACTIVITIES, [row], { next: "https://next" });
    const { result, text } = await activities({ adAccountId: "act_123456789" });
    expect(result.pagination).toMatchObject({ hasMore: true, nextCursor: null });
    expect(text.indexOf("More entries may exist")).toBeGreaterThan(-1);
    expect(text.indexOf("More entries may exist")).toBeLessThan(text.indexOf("["));
  });

  it("does not throw on a null row", async () => {
    stub.route({ host: GRAPH_HOST, path: ACTIVITIES, response: { data: [null] } });
    const { result } = await activities({ adAccountId: "act_123456789" });
    expect(result.activities).toEqual([{}]);
  });

  it("returns a long unclosed extra_data string as sent, without stalling", async () => {
    const broken = `"${'\\"'.repeat(100_000)}`;
    edge(ACTIVITIES, [{ extra_data: broken }]);
    const started = performance.now();
    const { result } = await activities({ adAccountId: "act_123456789" });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.activities).toEqual([{ extra_data: broken }]);
  });

  it("keeps extra_data as sent when an integer would be rounded", async () => {
    const big = '{"id":9007199254740993}';
    const quoted = '{"id":"9007199254740993","n":1.5}';
    edge(ACTIVITIES, [{ extra_data: big }, { extra_data: quoted }]);
    const { result } = await activities({ adAccountId: "act_123456789" });
    expect(result.activities).toEqual([
      { extra_data: big },
      { extra_data: { id: "9007199254740993", n: 1.5 } },
    ]);
  });

  it("keeps extra_data that is not a JSON object, and tolerates absent fields", async () => {
    edge(ACTIVITIES, [{ extra_data: "not json" }, { extra_data: "12" }, { event_type: "x" }]);
    const { result } = await activities({ adAccountId: "act_123456789" });
    expect(result.activities).toEqual([
      { extra_data: "not json" },
      { extra_data: "12" },
      { event_type: "x" },
    ]);
  });

  it("refuses a cursor without its window, a reversed window and a bare date", () => {
    const parse = (input: Record<string, unknown>) =>
      listActivitiesTool.inputSchema.safeParse({ adAccountId: "act_123456789", ...input }).success;
    expect(parse({ after: "A" })).toBe(false);
    expect(parse({ since: "2026-02-01T00:00:00Z", until: "2026-01-01T00:00:00Z" })).toBe(false);
    expect(parse({ since: "2026-01-01" })).toBe(false);
    // until defaults to now, so a later since is reversed too.
    expect(parse({ since: "2999-01-01T00:00:00Z" })).toBe(false);
    expect(parse({ limit: 1.5 })).toBe(false);
  });

  it("surfaces a Graph error", async () => {
    stub.route({
      host: GRAPH_HOST,
      path: ACTIVITIES,
      status: 400,
      response: { error: { code: 100, message: "business_id is required" } },
    });
    await expect(activities({ adAccountId: "act_123456789" })).rejects.toThrow(
      /business_id is required/
    );
  });
});
