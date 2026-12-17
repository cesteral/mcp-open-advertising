import { describe, it, expect } from "vitest";
import { summarizeTtdEntity } from "../../src/mcp-server/tools/utils/summarize-entity.js";

const adGroup = {
  AdGroupId: "ag1",
  AdGroupName: "One",
  CampaignId: "c1",
  Description: "d",
  RTBAttributes: { BaseBidCPM: { Amount: 1 } },
};

describe("summarizeTtdEntity", () => {
  it("keeps the ID, the name and the fields sent", () => {
    expect(summarizeTtdEntity("adGroup", adGroup, ["Description"])).toEqual({
      AdGroupId: "ag1",
      AdGroupName: "One",
      Description: "d",
    });
  });

  it("returns nothing for a row with no entity", () => {
    expect(summarizeTtdEntity("campaign", undefined)).toBeUndefined();
  });
});
