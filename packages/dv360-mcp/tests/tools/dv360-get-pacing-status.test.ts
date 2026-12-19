import { describe, it, expect } from "vitest";
import { getPacingStatusTool } from "../../src/mcp-server/tools/definitions/get-pacing-status.tool.js";

const {
  inputSchema: GetPacingStatusInputSchema,
  logic: getPacingStatusLogic,
  responseFormatter: getPacingStatusResponseFormatter,
} = getPacingStatusTool;

const ctx = { requestId: "r" } as any;

/**
 * Fleet review 2026-09 (ttd REST #31 follow-up): the formatter hard-coded "$"
 * whatever `currency` the caller passed, so a EUR account's budget read as dollars.
 */
describe("dv360_get_pacing_status formatter", () => {
  it("labels amounts with the requested currency, not $", async () => {
    const input = GetPacingStatusInputSchema.parse({
      advertiserId: "1234567",
      campaignId: "camp1",
      spendToDate: 2500,
      budgetTotal: 10000,
      flightStartDate: "2026-09-01",
      flightEndDate: "2026-10-31",
      currency: "EUR",
    });
    const result = await getPacingStatusLogic(input, ctx);
    const text = getPacingStatusResponseFormatter(result, input)[0].text;

    expect(text).not.toContain("$");
    expect(text).toContain(`Total: ${(10000).toLocaleString()} EUR`);
    expect(text).toContain(`Spent: ${(2500).toLocaleString()} EUR`);
    expect(text).toContain(`Remaining: ${(7500).toLocaleString()} EUR`);
    expect(text).toMatch(/Projected End Spend: [\d.,]+ EUR/);
  });
});

describe("dv360_get_pacing_status flight edge cases", () => {
  const parse = (over: Record<string, unknown>) =>
    GetPacingStatusInputSchema.parse({
      advertiserId: "1234567",
      campaignId: "9876543",
      spendToDate: 10,
      budgetTotal: 100,
      flightStartDate: "2999-01-01",
      flightEndDate: "2999-01-31",
      ...over,
    });

  it("reports a flight that has not started as NOT_STARTED, not BEHIND", async () => {
    const result = await getPacingStatusLogic(parse({}), ctx);
    expect(result.pacing.status).toBe("NOT_STARTED");
    expect(result.flight.totalDays).toBe(31);
    expect(getPacingStatusTool.outputSchema.safeParse(result).success).toBe(true);
  });

  it("rejects a flight that ends before it starts instead of returning negative days", () => {
    expect(() => parse({ flightStartDate: "2026-03-31", flightEndDate: "2026-03-01" })).toThrow(
      /before flightStartDate/
    );
  });

  it("reports a zero budget with spend as NOT_APPLICABLE with a warning", async () => {
    const result = await getPacingStatusLogic(
      parse({ flightStartDate: "2000-01-01", flightEndDate: "2000-01-31", budgetTotal: 0 }),
      ctx
    );
    expect(result.pacing.status).toBe("NOT_APPLICABLE");
    expect(result.warnings.map((w) => w.code)).toEqual(["SPEND_WITHOUT_BUDGET"]);
  });

  it("says in the campaignId description that the id is not verified", () => {
    const shape =
      (GetPacingStatusInputSchema as any).shape ??
      (GetPacingStatusInputSchema as any)._zod.def.shape;
    expect(shape.campaignId.description).toMatch(/not checked/);
  });
});
