// basis: TTD GraphQL reference, AdGroup.appliedBidLists, IBidList.bidLines, GeoSegment.geos and the
// StandardGeo union (open.thetradedesk.com/advertiser, API schema), read 2027-01-02; "Bid lists"
// guide: target lists limit delivery and an impression must meet all of them.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { graphqlQuery } = vi.hoisted(() => ({ graphqlQuery: vi.fn() }));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => ({ ttdService: { graphqlQuery } }),
}));

import {
  AD_GROUP_BID_LISTS_QUERY,
  BID_LIST_PLACES_QUERY,
  GetAdGroupLocationsOutputSchema,
  getAdGroupLocationsLogic,
  getAdGroupLocationsResponseFormatter,
} from "../../src/mcp-server/tools/definitions/get-ad-group-locations.tool.js";

const geoList = (over: Record<string, unknown> = {}) => ({
  id: "bl1",
  name: "Geo",
  adjustmentType: "INCLUSION",
  dimensions: ["HAS_GEO_SEGMENT_ID"],
  bidLinesCount: 1,
  ...over,
});

const adGroup = (nodes: unknown[], pageInfo: Record<string, unknown> = { hasNextPage: false }) => ({
  data: {
    adGroup: {
      id: "adg111aaa",
      advertiser: { id: "adv123abc" },
      campaign: { id: "camp456def" },
      appliedBidLists: { pageInfo, nodes },
    },
  },
});

const lines = (...geos: unknown[][]) => ({
  data: {
    bidList: {
      id: "bl1",
      bidLines: geos.map((nodes, i) => ({
        geoSegment: {
          id: `gs${i}`,
          name: `Place ${i}`,
          type: "COUNTRY",
          geos: { pageInfo: { hasNextPage: false }, nodes },
        },
      })),
    },
  },
});

const run = async () => {
  const result = await getAdGroupLocationsLogic({ adGroupId: "adg111aaa" }, {
    requestId: "r",
    timestamp: "t",
    operation: "test",
  } as never);
  return GetAdGroupLocationsOutputSchema.parse(result);
};

beforeEach(() => graphqlQuery.mockReset());

describe("ttd_get_ad_group_locations", () => {
  it("reads each geographic list with the country of every kind of place", async () => {
    graphqlQuery
      .mockResolvedValueOnce(
        adGroup([
          geoList({ bidLinesCount: 4 }),
          { id: "bl2", adjustmentType: "EXCLUSION", dimensions: ["HAS_DOMAIN_FRAGMENT_ID"] },
        ])
      )
      .mockResolvedValueOnce(
        lines(
          [{ __typename: "Country", shortName: "SE" }],
          [{ __typename: "Region", country: { shortName: "NO" } }],
          [{ __typename: "City", region: { country: { shortName: "DK" } } }],
          [{ __typename: "Zip", country: { shortName: "FI" } }]
        )
      );

    const result = await run();

    expect(result).toMatchObject({
      adGroupId: "adg111aaa",
      campaignId: "camp456def",
      advertiserId: "adv123abc",
      complete: true,
    });
    expect(result.lists).toHaveLength(1);
    expect(result.lists[0]!.places.map((place) => place.countries)).toEqual([
      ["SE"],
      ["NO"],
      ["DK"],
      ["FI"],
    ]);
    expect(graphqlQuery.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      [AD_GROUP_BID_LISTS_QUERY, { id: "adg111aaa", first: 100, after: null }],
      [BID_LIST_PLACES_QUERY, { id: "bl1", first: 100 }],
    ]);
  });

  it("says null, not nothing, for a place whose country is not stated", async () => {
    const more = lines([{ shortName: "SE" }]);
    more.data.bidList.bidLines[0]!.geoSegment.geos.pageInfo.hasNextPage = true;
    for (const answer of [
      lines([{ __typename: "Metro" }]),
      lines([{ shortName: "SE" }, { __typename: "Region", country: null }]),
      lines([]),
      more,
    ]) {
      graphqlQuery.mockResolvedValueOnce(adGroup([geoList()])).mockResolvedValueOnce(answer);
      expect((await run()).lists[0]!.places[0]!.countries).toBeNull();
    }
  });

  it("follows pages of bid lists", async () => {
    graphqlQuery
      .mockResolvedValueOnce(adGroup([], { hasNextPage: true, endCursor: "c1" }))
      .mockResolvedValueOnce(adGroup([geoList()]))
      .mockResolvedValueOnce(lines([{ shortName: "SE" }]));
    const result = await run();
    expect(graphqlQuery.mock.calls[1]![1]).toMatchObject({ after: "c1" });
    expect(result).toMatchObject({ complete: true, lists: [{ bidListId: "bl1" }] });
  });

  it("is incomplete when a list is too long, or its lines or pages are not all there", async () => {
    graphqlQuery.mockResolvedValueOnce(adGroup([geoList({ bidLinesCount: 1001 })]));
    const long = await run();
    expect(long).toMatchObject({ complete: false, lists: [{ places: [] }] });
    expect(getAdGroupLocationsResponseFormatter(long)[0]!.text).toContain("Incomplete");

    graphqlQuery
      .mockResolvedValueOnce(adGroup([geoList({ bidLinesCount: 2 })]))
      .mockResolvedValueOnce(lines([{ shortName: "SE" }]));
    expect((await run()).complete).toBe(false);

    graphqlQuery
      .mockResolvedValueOnce(adGroup([geoList()]))
      .mockResolvedValueOnce({ data: { bidList: { bidLines: [null] } } });
    expect((await run()).complete).toBe(false);

    graphqlQuery.mockResolvedValueOnce(adGroup([], {}));
    expect((await run()).complete).toBe(false);
  });

  it("reports a list of geofences or zip code groups, with no country for its places", async () => {
    for (const dimension of [
      "HAS_GEOFENCE_THIRD_PARTY_DATA_AND_BRAND",
      "HAS_EXTENDED_ZIP_CODE_GROUP_SEGMENT_THIRD_PARTY_DATA_ID",
    ]) {
      graphqlQuery
        .mockResolvedValueOnce(
          adGroup([geoList({ dimensions: [dimension, "HAS_DEVICE_TYPE_ID"] })])
        )
        .mockResolvedValueOnce({ data: { bidList: { bidLines: [{ geoSegment: null }] } } });
      const result = await run();
      expect(result.lists).toMatchObject([
        { dimensions: [dimension, "HAS_DEVICE_TYPE_ID"], places: [{ countries: null }] },
      ]);
      expect(getAdGroupLocationsResponseFormatter(result)[0]!.text).toContain("is limited by");
    }
  });

  it("stops after five pages, and then does not say that nothing limits the ad group", async () => {
    graphqlQuery.mockResolvedValue(adGroup([], { hasNextPage: true, endCursor: "c" }));
    const result = await run();
    expect(graphqlQuery).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ complete: false, lists: [] });
    const text = getAdGroupLocationsResponseFormatter(result)[0]!.text;
    expect(text).toContain("It is not known whether");
    expect(text).not.toContain("has no list");
  });

  it("says that nothing limits the ad group only when every list was read", async () => {
    graphqlQuery.mockResolvedValueOnce(adGroup([]));
    expect(getAdGroupLocationsResponseFormatter(await run())[0]!.text).toContain("has no list");
  });

  it("fails on a list that does not say what it is about", async () => {
    for (const node of [null, geoList({ dimensions: null })]) {
      graphqlQuery.mockResolvedValueOnce(adGroup([node]));
      await expect(run()).rejects.toThrow("did not return");
    }
  });

  it("fails on a GraphQL error or a missing answer, and never reports no limits", async () => {
    graphqlQuery.mockResolvedValueOnce({ data: null, errors: [{ message: "Not found" }] });
    await expect(run()).rejects.toThrow("Not found");
    graphqlQuery.mockResolvedValueOnce({ data: { adGroup: null } });
    await expect(run()).rejects.toThrow("did not return");
    graphqlQuery
      .mockResolvedValueOnce(adGroup([geoList()]))
      .mockResolvedValueOnce({ data: { bidList: null } });
    await expect(run()).rejects.toThrow("did not return");
  });
});
