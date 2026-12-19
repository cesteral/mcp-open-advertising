import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  createPacingTool,
  PACING_STATUS_GUIDANCE,
} from "../../src/utils/mcp/pacing-tool-factory.js";
import {
  calculatePacingStatus,
  isIsoCalendarDate,
  pacingInputProblem,
} from "../../src/utils/reporting/pacing.js";
import { NO_UNTRUSTED_CONTENT } from "../../src/utils/mcp/untrusted-content.js";

const ctx = { requestId: "r" } as never;

const tiktok = createPacingTool({
  toolName: "tiktok_get_pacing_status",
  accountId: { field: "advertiserId", schema: z.string().min(1).describe("TikTok Advertiser ID") },
  campaignIdSchema: z.string().min(1).describe("TikTok Campaign ID to check pacing for"),
  platformApi: "the TikTok API",
  populateGuidance: "To populate spend, first call `tiktok_get_report`.",
  exampleIds: [
    { accountId: "6987654321098765432", campaignId: "1798765432109876" },
    { accountId: "6912345678901234567", campaignId: "1712345678901234" },
  ],
});

const meta = createPacingTool({
  toolName: "meta_get_pacing_status",
  // Deliberately no `.min(1)`: the factory publishes whatever schema it is handed.
  accountId: { field: "adAccountId", schema: z.string().describe("Meta Ad Account ID") },
  campaignIdSchema: z.string().describe("Meta Campaign ID"),
  platformApi: "the Meta API",
  populateGuidance: "Meta guidance.",
  descriptions: {
    spendToDate: "Spend in the major unit",
    budgetTotal: "Budget in the major unit",
  },
  exampleIds: [
    { accountId: "act_1", campaignId: "11" },
    { accountId: "act_2", campaignId: "22" },
  ],
});

const baseInput = {
  campaignId: "c1",
  spendToDate: 2500,
  budgetTotal: 10000,
  flightStartDate: "2026-09-01",
  flightEndDate: "2026-10-31",
};

describe("createPacingTool", () => {
  it("uses the given tool name and keeps the shared title", () => {
    expect(tiktok.name).toBe("tiktok_get_pacing_status");
    expect(tiktok.title).toBe("Calculate Campaign Pacing (Client-Side)");
  });

  it("composes the description from the shared lead-in and the platform guidance", () => {
    expect(tiktok.description).toBe(
      "Client-side pacing calculator — does NOT call the TikTok API. " +
        "Computes actual vs expected delivery given caller-supplied budget, spend-to-date, and flight dates. " +
        PACING_STATUS_GUIDANCE +
        " To populate spend, first call `tiktok_get_report`."
    );
  });

  it("is read-only, never touches the platform, and declares no untrusted content", () => {
    expect(tiktok.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });
    expect(tiktok.annotations).not.toHaveProperty("cesteral");
    expect(tiktok.untrustedContent).toBe(NO_UNTRUSTED_CONTENT);
  });

  it("publishes the account id first, under the platform's own field name", () => {
    const shape = (tiktok.inputSchema as unknown as z.ZodObject<z.ZodRawShape>).shape;
    expect(Object.keys(shape)).toEqual([
      "advertiserId",
      "campaignId",
      "spendToDate",
      "budgetTotal",
      "flightStartDate",
      "flightEndDate",
      "currency",
    ]);
    const outShape = (tiktok.outputSchema as unknown as z.ZodObject<z.ZodRawShape>).shape;
    expect(Object.keys(outShape)[0]).toBe("advertiserId");
  });

  it("passes the server's id schemas through untouched", () => {
    expect(tiktok.inputSchema.safeParse({ ...baseInput, advertiserId: "" }).success).toBe(false);
    expect(meta.inputSchema.safeParse({ ...baseInput, adAccountId: "" }).success).toBe(true);
  });

  it("applies description overrides only where given", () => {
    const shape = (meta.inputSchema as unknown as z.ZodObject<z.ZodRawShape>).shape;
    expect(shape.spendToDate.description).toBe("Spend in the major unit");
    expect(shape.budgetTotal.description).toBe("Budget in the major unit");
    const defaults = (tiktok.inputSchema as unknown as z.ZodObject<z.ZodRawShape>).shape;
    expect(defaults.spendToDate.description).toBe("Total spend to date in account currency");
    expect(defaults.budgetTotal.description).toBe("Total campaign budget in account currency");
  });

  it("defaults currency to USD and rejects malformed or negative input", () => {
    const parsed = tiktok.inputSchema.parse({ ...baseInput, advertiserId: "a" });
    expect(parsed.currency).toBe("USD");
    expect(
      tiktok.inputSchema.safeParse({ ...baseInput, advertiserId: "a", flightStartDate: "09/01/26" })
        .success
    ).toBe(false);
    expect(
      tiktok.inputSchema.safeParse({ ...baseInput, advertiserId: "a", spendToDate: -1 }).success
    ).toBe(false);
  });

  it("publishes two examples that validate against the input schema", () => {
    for (const tool of [tiktok, meta]) {
      expect(tool.inputExamples).toHaveLength(2);
      for (const example of tool.inputExamples ?? []) {
        expect(tool.inputSchema.safeParse(example.input).success).toBe(true);
      }
    }
    expect(tiktok.inputExamples?.[0]?.input).toMatchObject({
      advertiserId: "6987654321098765432",
      campaignId: "1798765432109876",
    });
    expect(meta.inputExamples?.[1]?.input).toMatchObject({
      adAccountId: "act_2",
      campaignId: "22",
    });
  });

  it("echoes the account id under its own field name and computes the budget block", async () => {
    const input = tiktok.inputSchema.parse({
      ...baseInput,
      advertiserId: "adv1",
      currency: "EUR",
    });
    const result = await tiktok.logic(input, ctx);

    expect(result.advertiserId).toBe("adv1");
    expect(result).not.toHaveProperty("adAccountId");
    expect(result.campaignId).toBe("c1");
    expect(result.budget).toEqual({ total: 10000, spent: 2500, remaining: 7500, currency: "EUR" });
    expect(result.flight).toMatchObject({ startDate: "2026-09-01", endDate: "2026-10-31" });
    expect(["ON_PACE", "AHEAD", "BEHIND", "SEVERELY_BEHIND"]).toContain(result.pacing.status);
    expect(result.warnings).toEqual([]);
    expect(tiktok.outputSchema.safeParse(result).success).toBe(true);
  });

  it("never reports a negative remaining budget", async () => {
    const input = tiktok.inputSchema.parse({
      ...baseInput,
      advertiserId: "adv1",
      spendToDate: 12000,
    });
    expect((await tiktok.logic(input, ctx)).budget.remaining).toBe(0);
  });

  it("labels amounts with the requested currency, not $", async () => {
    const input = tiktok.inputSchema.parse({
      ...baseInput,
      advertiserId: "adv1",
      currency: "GBP",
    });
    const text = tiktok.responseFormatter(await tiktok.logic(input, ctx))[0]!.text;

    expect(text).not.toContain("$");
    expect(text).toContain(`Total: ${(10000).toLocaleString()} GBP`);
    expect(text).toContain(`Spent: ${(2500).toLocaleString()} GBP`);
    expect(text).toMatch(/Projected End Spend: [\d.,]+ GBP/);
    expect(text).toContain('Campaign "c1" Pacing Status:');
  });

  it("maps each status to its text marker", () => {
    const base = {
      advertiserId: "a",
      campaignId: "c",
      budget: { total: 1, spent: 1, remaining: 0, currency: "USD" },
      flight: { startDate: "s", endDate: "e", daysElapsed: 1, daysRemaining: 1, totalDays: 2 },
      warnings: [],
      timestamp: "2026-09-01T00:00:00.000Z",
    };
    const pacing = (status: keyof typeof marker) => ({
      expectedSpendPercent: 50,
      actualSpendPercent: 50,
      pacingRatio: 1,
      projectedEndSpend: 1,
      status,
    });
    const marker = {
      ON_PACE: "[OK]",
      AHEAD: "[AHEAD]",
      BEHIND: "[BEHIND]",
      SEVERELY_BEHIND: "[CRITICAL]",
      NOT_STARTED: "[NOT STARTED]",
      NOT_APPLICABLE: "[N/A]",
    } as const;
    for (const status of Object.keys(marker) as (keyof typeof marker)[]) {
      const text = tiktok.responseFormatter({ ...base, pacing: pacing(status) })[0]!.text;
      expect(text).toContain(`${marker[status]} Status: ${status}`);
    }
  });
});

describe("createPacingTool currencyOptional", () => {
  const tool = createPacingTool({
    toolName: "tiktok_get_pacing_status",
    accountId: { field: "advertiserId", schema: z.string().min(1) },
    campaignIdSchema: z.string().min(1),
    platformApi: "the TikTok API",
    populateGuidance: "g",
    currencyOptional: true,
    exampleIds: [
      { accountId: "1", campaignId: "11" },
      { accountId: "2", campaignId: "22" },
    ],
  });

  it("has no USD default and reports XXX when currency is omitted", async () => {
    const input = tool.inputSchema.parse({ advertiserId: "1", ...baseInput });
    expect(input.currency).toBeUndefined();
    const result = await tool.logic(input, ctx);
    expect(result.budget.currency).toBe("XXX");
    expect(tool.responseFormatter(result)[0]!.text).not.toContain("USD");
  });

  it("keeps a given currency, and the legacy default is unchanged without the option", async () => {
    const given = await tool.logic(
      tool.inputSchema.parse({ advertiserId: "1", ...baseInput, currency: "SEK" }),
      ctx
    );
    expect(given.budget.currency).toBe("SEK");
    expect(tiktok.inputSchema.parse({ advertiserId: "1", ...baseInput }).currency).toBe("USD");
  });
});

describe("strict pacing on every pacing tool (#519)", () => {
  const input = (over: Record<string, unknown>) =>
    tiktok.inputSchema.parse({ advertiserId: "1", ...baseInput, ...over });

  it("reports a flight that has not started as NOT_STARTED, not BEHIND", async () => {
    const out = await tiktok.logic(
      input({ flightStartDate: "2999-01-01", flightEndDate: "2999-01-31", spendToDate: 10 }),
      ctx
    );
    expect(out.pacing.status).toBe("NOT_STARTED");
    expect(out.pacing.pacingRatio).toBe(0);
    expect(out.flight.daysElapsed).toBe(0);
    expect(out.flight.totalDays).toBe(31);
    expect(out.warnings).toEqual([]);
    expect(tiktok.outputSchema.safeParse(out).success).toBe(true);
    expect(tiktok.responseFormatter(out)[0]!.text).toContain("[NOT STARTED] Status: NOT_STARTED");
  });

  it("reports a zero budget as NOT_APPLICABLE with no warning when nothing was spent", async () => {
    const out = await tiktok.logic(
      input({
        flightStartDate: "2000-01-01",
        flightEndDate: "2000-01-31",
        budgetTotal: 0,
        spendToDate: 0,
      }),
      ctx
    );
    expect(out.pacing.status).toBe("NOT_APPLICABLE");
    expect(out.pacing.actualSpendPercent).toBe(0);
    expect(out.pacing.pacingRatio).toBe(0);
    expect(out.warnings).toEqual([]);
    expect(tiktok.outputSchema.safeParse(out).success).toBe(true);
  });

  it("warns explicitly when a zero budget has positive spend, instead of reporting it behind", async () => {
    const out = await tiktok.logic(
      input({
        flightStartDate: "2000-01-01",
        flightEndDate: "2000-01-31",
        budgetTotal: 0,
        spendToDate: 250,
      }),
      ctx
    );
    expect(out.pacing.status).toBe("NOT_APPLICABLE");
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]!.code).toBe("SPEND_WITHOUT_BUDGET");
    expect(out.warnings[0]!.message).toMatch(/250/);
    expect(tiktok.outputSchema.safeParse(out).success).toBe(true);
    const text = tiktok.responseFormatter(out)[0]!.text;
    expect(text).toContain("[N/A] Status: NOT_APPLICABLE");
    expect(text).toContain("Warnings:");
    expect(text).toContain("[SPEND_WITHOUT_BUDGET]");
  });

  it("reports a zero budget on a future flight as NOT_APPLICABLE, keeping the warning", async () => {
    const out = await tiktok.logic(
      input({
        flightStartDate: "2999-01-01",
        flightEndDate: "2999-01-31",
        budgetTotal: 0,
        spendToDate: 5,
      }),
      ctx
    );
    expect(out.pacing.status).toBe("NOT_APPLICABLE");
    expect(out.warnings.map((w) => w.code)).toEqual(["SPEND_WITHOUT_BUDGET"]);
  });

  it("rejects a flight that ends before it starts in the input schema", () => {
    const parsed = tiktok.inputSchema.safeParse({
      advertiserId: "1",
      ...baseInput,
      flightStartDate: "2026-03-31",
      flightEndDate: "2026-03-01",
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toMatch(/before flightStartDate/);
    expect(parsed.error?.issues[0]?.path).toEqual(["flightEndDate"]);
  });

  it("rejects dates that match YYYY-MM-DD but are not calendar days", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "2025-02-29", "2026-04-31", "2026-00-10"]) {
      expect(
        tiktok.inputSchema.safeParse({ advertiserId: "1", ...baseInput, flightStartDate: bad })
          .success,
        bad
      ).toBe(false);
    }
    expect(
      tiktok.inputSchema.safeParse({
        advertiserId: "1",
        ...baseInput,
        flightStartDate: "2028-02-29",
        flightEndDate: "2028-03-31",
      }).success
    ).toBe(true);
  });

  it("rejects negative and non-finite amounts", () => {
    for (const over of [
      { spendToDate: -1 },
      { budgetTotal: -0.01 },
      { budgetTotal: Number.POSITIVE_INFINITY },
      { spendToDate: Number.NaN },
    ]) {
      expect(
        tiktok.inputSchema.safeParse({ advertiserId: "1", ...baseInput, ...over }).success
      ).toBe(false);
    }
  });

  it("refuses invalid input as InvalidParams even when the schema is skipped", async () => {
    await expect(
      tiktok.logic(
        {
          advertiserId: "1",
          ...baseInput,
          flightStartDate: "2026-03-31",
          flightEndDate: "2026-03-01",
          currency: "USD",
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringMatching(/before flightStartDate/),
    });
  });

  it("keeps the ratio statuses for a started flight with a budget", async () => {
    const out = await tiktok.logic(
      input({ flightStartDate: "2000-01-01", flightEndDate: "2000-01-31" }),
      ctx
    );
    expect(out.pacing.status).toBe("SEVERELY_BEHIND");
  });

  it("publishes the two extra statuses and the warnings on every factory tool", () => {
    for (const tool of [tiktok, meta]) {
      const out = tool.outputSchema as unknown as z.ZodObject<z.ZodRawShape>;
      const json = z.toJSONSchema(out) as {
        properties: { pacing: { properties: { status: { enum: string[] } } } };
        required: string[];
      };
      expect(json.properties.pacing.properties.status.enum).toEqual([
        "ON_PACE",
        "AHEAD",
        "BEHIND",
        "SEVERELY_BEHIND",
        "NOT_STARTED",
        "NOT_APPLICABLE",
      ]);
      expect(json.required).toContain("warnings");
      expect(tool.description).toContain(PACING_STATUS_GUIDANCE);
    }
  });
});

describe("calculatePacingStatus", () => {
  const base = {
    spendToDate: 500,
    budgetTotal: 1000,
    flightStartDate: "2024-01-01",
    flightEndDate: "2024-01-31",
  };

  it("classifies by the ratio of actual to expected spend on a given day", () => {
    expect(calculatePacingStatus({ ...base, today: "2024-01-16" }).status).toBe("ON_PACE");
    expect(calculatePacingStatus({ ...base, spendToDate: 800, today: "2024-01-10" }).status).toBe(
      "AHEAD"
    );
    expect(calculatePacingStatus({ ...base, spendToDate: 550, today: "2024-01-20" }).status).toBe(
      "BEHIND"
    );
    expect(calculatePacingStatus({ ...base, spendToDate: 200, today: "2024-01-25" }).status).toBe(
      "SEVERELY_BEHIND"
    );
  });

  it("treats the start day itself as started (day 1), and the day before as NOT_STARTED", () => {
    expect(calculatePacingStatus({ ...base, today: "2024-01-01" }).daysElapsed).toBe(1);
    expect(calculatePacingStatus({ ...base, today: "2023-12-31" }).status).toBe("NOT_STARTED");
  });

  it("reports an overspent zero budget as NOT_APPLICABLE, never SEVERELY_BEHIND", () => {
    const out = calculatePacingStatus({ ...base, budgetTotal: 0, today: "2024-01-16" });
    expect(out.status).toBe("NOT_APPLICABLE");
    expect(out.warnings.map((w) => w.code)).toEqual(["SPEND_WITHOUT_BUDGET"]);
    expect(out.projectedEndSpend).toBeGreaterThan(500);
  });

  it("throws a RangeError on invalid input", () => {
    expect(() => calculatePacingStatus({ ...base, flightEndDate: "2023-12-01" })).toThrow(
      RangeError
    );
    expect(() => calculatePacingStatus({ ...base, flightStartDate: "2024-02-30" })).toThrow(
      /not a calendar date/
    );
    expect(() => calculatePacingStatus({ ...base, budgetTotal: -1 })).toThrow(/budgetTotal/);
  });

  it("names the problem, or nothing for valid input", () => {
    expect(pacingInputProblem(base)).toBeUndefined();
    expect(pacingInputProblem({ ...base, spendToDate: Number.NaN })).toMatch(/spendToDate/);
    expect(isIsoCalendarDate("2024-02-29")).toBe(true);
    expect(isIsoCalendarDate("2023-02-29")).toBe(false);
    expect(isIsoCalendarDate("2024-2-1")).toBe(false);
  });
});
