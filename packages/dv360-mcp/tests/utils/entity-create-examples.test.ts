import { describe, it, expect } from "vitest";
import { getEntityExampleByOperation } from "../../src/mcp-server/tools/utils/entity-examples.js";

describe("create examples carry the fields DV360 requires on create", () => {
  it("line item example sets containsEuPoliticalAds", () => {
    const ex = getEntityExampleByOperation("lineItem", "Create line item");
    expect(ex?.data.containsEuPoliticalAds).toBe("DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
  });

  it("insertion order example sets kpi and optimizationObjective", () => {
    const ex = getEntityExampleByOperation("insertionOrder", "Create insertion order");
    expect(ex?.data.optimizationObjective).toBeDefined();
    expect(ex?.data.kpi).toBeDefined();
  });
});
