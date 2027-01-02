// basis: TTD GraphQL reference, Query.campaigns (CampaignFilterInput.advertiserId, cursor paging),
// Campaign.reporting.generalReporting ("depending on the selected dimension fields ... hourly, daily,
// or lifetime") and CurrencyMetric.advertiserCurrency (open.thetradedesk.com/advertiser, API schema),
// read 2027-01-02.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { graphqlQuery } = vi.hoisted(() => ({ graphqlQuery: vi.fn() }));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => ({ ttdService: { graphqlQuery } }),
}));

import {
  CAMPAIGN_SPEND_QUERY,
  GetCampaignSpendOutputSchema,
  getCampaignSpendLogic,
} from "../../src/mcp-server/tools/definitions/get-campaign-spend.tool.js";

const node = (id: string, ...spends: Array<number | null>) => ({
  id,
  reporting: {
    generalReporting: {
      pageInfo: { hasNextPage: false },
      nodes: spends.map((spend) => ({ metrics: { spend: { advertiserCurrency: spend } } })),
    },
  },
});

const page = (nodes: unknown[], pageInfo: Record<string, unknown> = { hasNextPage: false }) => ({
  data: { campaigns: { pageInfo, nodes } },
});

const run = async (pageToken?: string) => {
  const result = await getCampaignSpendLogic(
    { advertiserId: "adv123abc", ...(pageToken ? { pageToken } : {}) },
    { requestId: "r", timestamp: "t", operation: "test" } as never
  );
  return GetCampaignSpendOutputSchema.parse(result);
};

beforeEach(() => graphqlQuery.mockReset());

describe("ttd_get_campaign_spend", () => {
  it("asks for one advertiser's campaigns and their all-time spend", async () => {
    graphqlQuery.mockResolvedValueOnce(page([node("camp1", 125.5)]));

    const result = await run();

    expect(graphqlQuery.mock.calls[0]!.slice(0, 2)).toEqual([
      CAMPAIGN_SPEND_QUERY,
      { advertiserId: "adv123abc", first: 25, after: null },
    ]);
    expect(CAMPAIGN_SPEND_QUERY).toContain("spend { advertiserCurrency }");
    expect(result.campaigns).toEqual([{ campaignId: "camp1", spend: 125.5 }]);
    expect(result.nextPageToken).toBeUndefined();
  });

  it("gives null, never zero, where TTD states no single spend figure", async () => {
    graphqlQuery.mockResolvedValueOnce(
      page([
        node("none"),
        node("unset", null),
        node("split", 1, 2),
        { id: "bare", reporting: null },
        {
          id: "more",
          reporting: {
            generalReporting: {
              pageInfo: { hasNextPage: true },
              nodes: [{ metrics: { spend: { advertiserCurrency: 9 } } }],
            },
          },
        },
        node("zero", 0),
      ])
    );

    const result = await run();

    expect(result.campaigns.map((c) => c.spend)).toEqual([null, null, null, null, null, 0]);
  });

  it("hands on the cursor while more campaigns follow", async () => {
    graphqlQuery.mockResolvedValueOnce(page([node("c", 1)], { hasNextPage: true, endCursor: "x" }));

    const result = await run("w");

    expect(graphqlQuery.mock.calls[0]![1]).toMatchObject({ after: "w" });
    expect(result.nextPageToken).toBe("x");
  });

  it.each([
    ["no campaign list", { data: { campaigns: null } }],
    ["no page marker", page([node("c", 1)], {})],
    ["more pages and no cursor", page([node("c", 1)], { hasNextPage: true })],
    ["a campaign without an id", page([{ reporting: null }])],
  ])("fails where TTD returns %s, so no list is taken for whole", async (_what, answer) => {
    graphqlQuery.mockResolvedValueOnce(answer);

    await expect(run()).rejects.toThrow("TTD did not return");
  });

  it("fails on a GraphQL error", async () => {
    graphqlQuery.mockResolvedValueOnce({ errors: [{ message: "nope" }] });

    await expect(run()).rejects.toThrow("nope");
  });
});
