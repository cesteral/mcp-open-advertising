import { describe, it, expect } from "vitest";
import { z } from "zod";
import { manageCustomBiddingScriptTool } from "../../src/mcp-server/tools/definitions/manage-custom-bidding-script.tool.js";
import { manageCustomBiddingRulesTool } from "../../src/mcp-server/tools/definitions/manage-custom-bidding-rules.tool.js";

// The `writeOutcome` text of the two upload tools must agree with what the
// code does: a definitive 4xx (Google error format) on the resource create is
// `refused`, anything else after the bytes upload is `unknown`. Behaviour:
// tests/integration/write-outcome.test.ts ("is refused ... definitively rejects
// the resource create" and the `unknown` cases beside it); classification:
// src/services/dv360/write-outcome.ts.
describe.each([
  ["script", manageCustomBiddingScriptTool],
  ["rules", manageCustomBiddingRulesTool],
])("custom bidding %s writeOutcome description", (kind, tool) => {
  const text = (
    z.toJSONSchema(tool.outputSchema as z.ZodType) as {
      properties: { writeOutcome: { description: string } };
    }
  ).properties.writeOutcome.description;

  it(`says a definitive 4xx on the ${kind} resource create is refused`, () => {
    expect(text).toContain(`the ${kind} resource create after it`);
    expect(text).toMatch(
      /definitively rejected either request with a 4xx in Google's error format/
    );
  });

  it("keeps anything else after the upload unknown, and no longer says every later failure is unknown", () => {
    expect(text).toMatch(/`unknown` for anything else/);
    expect(text).not.toContain("any failure after the bytes were uploaded");
  });
});
