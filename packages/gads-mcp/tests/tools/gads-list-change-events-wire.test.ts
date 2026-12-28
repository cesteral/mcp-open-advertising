// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `gads_list_change_events` over real session services, with only `fetch` stubbed. The stub answers only the fields the
 * query selects, as `googleAds:search` does.
 *
 * basis: Google Ads API v26 field references
 *   https://developers.google.com/google-ads/api/fields/v26/change_event
 * and https://developers.google.com/google-ads/api/docs/change-event (date
 * filter within the past 30 days, LIMIT of at most 10,000). Neither names a time
 * zone; the Google Ads API team does, for `change_date_time`:
 * https://groups.google.com/g/adwords-api/c/ajtFPMP97Js
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequestContext } from "@cesteral/shared";
import {
  listChangeEventsLogic,
  listChangeEventsResponseFormatter,
  ListChangeEventsInputSchema,
  ListChangeEventsOutputSchema,
} from "../../src/mcp-server/tools/definitions/list-change-events.tool.js";
import { allTools } from "../../src/mcp-server/tools/index.js";
import {
  installFetchStub,
  createWireSession,
  type FetchStub,
  type WireSession,
  type WireRequest,
} from "../helpers/wire.js";

const CID = "1234567890";
const PATH = `/v26/customers/${CID}/googleAds:search`;

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Project each row onto the query's SELECT clause, as Google does. */
function search(rows: Array<Record<string, any>>, nextPageToken?: string) {
  return (req: WireRequest) => {
    const { query } = req.body as { query: string };
    if (query === ZONE_QUERY) return { results: [{ customer: { timeZone } }] };
    const [, resource] = /FROM (\w+)/.exec(query)!;
    const fields = /SELECT (.+) FROM/
      .exec(query)![1]
      .split(",")
      .map((f) => camel(f.trim().replace(`${resource}.`, "")));
    const key = camel(resource!);
    return {
      results: rows.map((row) => ({
        [key]: Object.fromEntries(fields.filter((f) => f in row).map((f) => [f, row[f]])),
      })),
      ...(nextPageToken ? { nextPageToken } : {}),
    };
  };
}

let stub: FetchStub;
let session: WireSession;

const sdk = () => ({ sessionId: session.sessionId });
const ctx = () => createRequestContext({ operation: "test" });
const ZONE_QUERY = "SELECT customer.time_zone FROM customer";
const queryIn = (r: WireRequest) => (r.body as { query: string }).query;
const allSearches = () => stub.requests.filter((r) => r.path.endsWith("googleAds:search"));
/** The change queries, without the read of the account's time zone. */
const searches = () => allSearches().filter((r) => queryIn(r) !== ZONE_QUERY);
let timeZone: string;
const queryOf = (i = 0) => queryIn(searches()[i]!);

beforeEach(() => {
  timeZone = "UTC";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-10T23:30:00Z"));
  stub = installFetchStub();
  session = createWireSession();
});

afterEach(() => {
  session.dispose();
  stub.restore();
  vi.useRealTimers();
});

const EVENT_SELECT =
  "SELECT change_event.change_date_time, change_event.change_resource_type, " +
  "change_event.change_resource_name, change_event.resource_change_operation, " +
  "change_event.client_type, change_event.user_email, change_event.changed_fields, " +
  "change_event.old_resource, change_event.new_resource, change_event.campaign, " +
  "change_event.ad_group FROM change_event";

const events = (input: Record<string, unknown> = {}) =>
  listChangeEventsLogic(
    ListChangeEventsInputSchema.parse({ customerId: CID, ...input }),
    ctx(),
    sdk()
  );

describe("gads_list_change_events", () => {
  const UPDATE = {
    changeDateTime: "2026-03-09 14:02:11.123456",
    changeResourceType: "CAMPAIGN_BUDGET",
    changeResourceName: `customers/${CID}/campaignBudgets/111`,
    resourceChangeOperation: "UPDATE",
    clientType: "GOOGLE_ADS_WEB_CLIENT",
    userEmail: "person@example.com",
    changedFields: "amountMicros",
    oldResource: { campaignBudget: { amountMicros: "1000000", name: "unchanged" } },
    newResource: { campaignBudget: { amountMicros: "2000000", name: "unchanged" } },
    campaign: `customers/${CID}/campaigns/222`,
    adGroup: `customers/${CID}/adGroups/333`,
  };

  it("asks for the last 7 days, newest first, at most 50, by default", async () => {
    stub.route({ path: PATH, response: search([UPDATE]) });

    const result = await events();

    expect(searches()[0]).toMatchObject({ method: "POST", path: PATH });
    expect(searches()[0]!.body).toEqual({
      query:
        `${EVENT_SELECT} WHERE change_event.change_date_time >= '2026-03-04' ` +
        "AND change_event.change_date_time < '2026-03-11' " +
        "ORDER BY change_event.change_date_time DESC LIMIT 50",
    });
    expect(result.changes).toEqual([
      {
        changedAt: "2026-03-09 14:02:11.123456",
        resourceType: "CAMPAIGN_BUDGET",
        resourceName: `customers/${CID}/campaignBudgets/111`,
        operation: "UPDATE",
        clientType: "GOOGLE_ADS_WEB_CLIENT",
        userEmail: "person@example.com",
        changedFields: ["amountMicros"],
        campaignId: "222",
        adGroupId: "333",
        oldValues: { amountMicros: "1000000" },
        newValues: { amountMicros: "2000000" },
      },
    ]);
    expect(result).toMatchObject({
      startDate: "2026-03-04",
      endDate: "2026-03-10",
      limitReached: false,
    });
    ListChangeEventsOutputSchema.parse(result);
  });

  it.each([
    // [time, zone, first day, last day]: seven dates ending on the account's today.
    ["2026-03-10T23:30:00Z", "Asia/Tokyo", "2026-03-05", "2026-03-11"],
    ["2026-03-10T14:59:59Z", "Asia/Tokyo", "2026-03-04", "2026-03-10"],
    ["2026-03-10T15:00:00Z", "Asia/Tokyo", "2026-03-05", "2026-03-11"],
    ["2026-03-11T00:30:00Z", "America/Los_Angeles", "2026-03-04", "2026-03-10"],
    // The US clock change on 8 March is inside the window and moves no date.
    ["2026-03-11T06:59:59Z", "America/Los_Angeles", "2026-03-04", "2026-03-10"],
    ["2026-03-11T07:00:00Z", "America/Los_Angeles", "2026-03-05", "2026-03-11"],
  ])("at %s in %s shows and asks for %s to %s", async (now, zone, startDate, endDate) => {
    vi.setSystemTime(new Date(now));
    timeZone = zone;
    stub.route({ path: PATH, response: search([]) });

    const result = await events();

    const dayAfter = `2026-03-${Number(endDate.slice(-2)) + 1}`;
    expect(result).toMatchObject({ startDate, endDate });
    expect(listChangeEventsResponseFormatter(result)[0]!.text).toContain(
      `for ${startDate} to ${endDate} (both included, account time zone)`
    );
    expect(queryOf()).toContain(
      `change_event.change_date_time >= '${startDate}' AND change_event.change_date_time < '${dayAfter}'`
    );
  });

  it("ends a range with only a startDate on the account's today", async () => {
    timeZone = "Asia/Tokyo";
    stub.route({ path: PATH, response: search([]) });

    expect(await events({ startDate: "2026-03-01" })).toMatchObject({
      startDate: "2026-03-01",
      endDate: "2026-03-11",
    });
    expect(await events({ startDate: "2026-03-12" })).toMatchObject({
      startDate: "2026-03-12",
      endDate: "2026-03-12",
    });
  });

  it("refuses to guess the default dates when the time zone cannot be read", async () => {
    stub.route({ path: PATH, response: { results: [] } });

    await expect(events()).rejects.toThrow("time_zone");
    expect(searches()).toEqual([]);
  });

  it("filters by dates, campaign, resource types and maxResults", async () => {
    stub.route({ path: PATH, response: search([]) });

    await events({
      startDate: "2026-02-27",
      endDate: "2026-02-28",
      campaignId: "222",
      resourceTypes: ["CAMPAIGN", "AD_GROUP_AD"],
      maxResults: 10000,
    });

    expect(queryOf()).toBe(
      `${EVENT_SELECT} WHERE change_event.change_date_time >= '2026-02-27' ` +
        "AND change_event.change_date_time < '2026-03-01' " +
        `AND change_event.campaign = 'customers/${CID}/campaigns/222' ` +
        "AND change_event.change_resource_type IN ('CAMPAIGN', 'AD_GROUP_AD') " +
        "ORDER BY change_event.change_date_time DESC LIMIT 10000"
    );
    // Both dates given: the account's time zone is not needed, so not read.
    expect(allSearches()).toHaveLength(1);
  });

  it("reads nested, repeated and false values, and omits what is absent", async () => {
    stub.route({
      path: PATH,
      response: search([
        {
          changeResourceType: "AD_GROUP_AD",
          resourceChangeOperation: "CREATE",
          changedFields: "status,ad.finalUrls,ad.name,primary_status",
          newResource: {
            adGroupAd: {
              status: "PAUSED",
              primaryStatus: false,
              ad: { finalUrls: ["https://example.com"] },
            },
          },
        },
        {},
      ]),
    });

    const result = await events();

    expect(result.changes[0]).toStrictEqual({
      resourceType: "AD_GROUP_AD",
      operation: "CREATE",
      changedFields: ["status", "ad.finalUrls", "ad.name", "primaryStatus"],
      newValues: {
        status: "PAUSED",
        "ad.finalUrls": ["https://example.com"],
        primaryStatus: false,
      },
    });
    expect(result.changes[1]).toStrictEqual({});
  });

  it("says when the limit was reached", async () => {
    stub.route({ path: PATH, response: search([UPDATE]) });

    const result = await events({ maxResults: 1 });

    expect(result.limitReached).toBe(true);
    expect(listChangeEventsResponseFormatter(result)[0]!.text).toContain("Limit reached");
  });

  it("says there may be more when Google returns a page token, even with no rows", async () => {
    stub.route({ path: PATH, response: search([], "next") });

    const result = await events();

    expect(result.limitReached).toBe(true);
    expect(listChangeEventsResponseFormatter(result)[0]!.text).toContain("Limit reached");
  });

  it.each([
    // [endDate, expected startDate]; today is 2026-03-10, so 29 days ago is 02-09.
    ["2026-03-01", "2026-02-23"],
    ["2026-02-12", "2026-02-09"],
    ["2026-02-01", "2026-02-01"],
  ])("with only endDate %s starts at %s", async (endDate, startDate) => {
    stub.route({ path: PATH, response: search([]) });

    expect((await events({ endDate })).startDate).toBe(startDate);
    expect(queryOf()).toContain(`change_event.change_date_time >= '${startDate}'`);
  });

  it("keeps the whole resource when no changed fields are listed", async () => {
    const budget = { amountMicros: "1000000", name: "Example" };
    stub.route({
      path: PATH,
      response: search([
        {
          changeResourceType: "CAMPAIGN_BUDGET",
          resourceChangeOperation: "REMOVE",
          oldResource: { campaignBudget: budget },
          newResource: {},
        },
      ]),
    });

    expect((await events()).changes).toStrictEqual([
      { resourceType: "CAMPAIGN_BUDGET", operation: "REMOVE", oldValues: budget },
    ]);
  });

  it("does not let an empty answer read as nothing changed", async () => {
    stub.route({ path: PATH, response: search([]) });

    const [text] = listChangeEventsResponseFormatter(await events());

    expect(text!.text).toContain("Google Ads Editor");
    expect(text!.text).toContain("3 minutes");
    expect(text!.text).toContain("30 days");
  });

  it("refuses malformed or reversed dates and limits above 10000", () => {
    for (const bad of [
      { startDate: "2026-2-1" },
      { startDate: "2026-02-30" },
      { startDate: "2026-03-02", endDate: "2026-03-01" },
      { maxResults: 10001 },
      { resourceTypes: [] },
    ]) {
      expect(ListChangeEventsInputSchema.safeParse({ customerId: CID, ...bad }).success).toBe(
        false
      );
    }
  });

  it("surfaces a platform error", async () => {
    stub.route({ path: PATH, status: 400, response: { error: { message: "START_DATE_TOO_OLD" } } });
    await expect(events({ startDate: "2025-01-01" })).rejects.toThrow();
  });
});

describe("registration", () => {
  it("is an ungoverned read that marks its output untrusted", () => {
    const tool = allTools.find((t) => t.name === "gads_list_change_events")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.annotations).not.toHaveProperty("cesteral");
    expect(tool.untrustedContent).toMatchObject({ contentBlocks: [0] });
  });
});
