import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  getInsightsBreakdownsLogic,
  getInsightsBreakdownsResponseFormatter,
  GetInsightsBreakdownsInputSchema,
} from "../../src/mcp-server/tools/definitions/get-insights-breakdowns.tool.js";
import { getInsightsLogic } from "../../src/mcp-server/tools/definitions/get-insights.tool.js";
import {
  META_INSIGHTS_COUNT_MAX_ROWS,
  META_INSIGHTS_MAX_PAGES,
} from "../../src/mcp-server/tools/utils/insights-view.js";

const ctx = { requestId: "req-1", timestamp: new Date().toISOString(), operation: "test" } as any;
const sdk = { sessionId: "s-1" } as any;

/** Rows with actions, so the missing-actions warning stays out of the paging ones. */
const actions = [{ action_type: "link_click", value: "1" }];

/** An age x gender report: 6 x 3 = 18 rows. */
const ALL_ROWS = ["18-24", "25-34", "35-44", "45-54", "55-64", "65+"].flatMap((age) =>
  ["female", "male", "unknown"].map((gender) => ({ age, gender, impressions: "10", actions }))
);

/**
 * Serves ALL_ROWS the way Graph does: at most `pageSize` rows a page (or the
 * requested limit, if smaller), with a cursor only while rows remain.
 */
function pagedService(pageSize: number) {
  return vi.fn(async (_id: string, opts: { limit?: number; after?: string }) => {
    const start = opts.after ? Number(opts.after) : 0;
    const end = Math.min(start + Math.min(pageSize, opts.limit ?? pageSize), ALL_ROWS.length);
    return {
      data: ALL_ROWS.slice(start, end),
      nextCursor: end < ALL_ROWS.length ? String(end) : undefined,
    };
  });
}

function parse(input: Record<string, unknown>) {
  return GetInsightsBreakdownsInputSchema.parse({
    entityId: "act_123",
    breakdowns: ["age", "gender"],
    ...input,
  });
}

function text(out: any): string {
  return (getInsightsBreakdownsResponseFormatter(out)[0] as any).text;
}

describe("meta_get_insights_breakdowns paging (default: one Graph call)", () => {
  let getInsightsBreakdowns: ReturnType<typeof pagedService>;

  beforeEach(() => {
    vi.clearAllMocks();
    getInsightsBreakdowns = pagedService(6);
    mockResolveSessionServices.mockReturnValue({
      metaInsightsService: { getInsightsBreakdowns },
    });
  });

  it("reads only the rows the view returns", async () => {
    await getInsightsBreakdownsLogic(parse({ maxRows: 5 }), ctx, sdk);

    expect(getInsightsBreakdowns).toHaveBeenCalledOnce();
    expect(getInsightsBreakdowns.mock.calls[0][1].limit).toBe(5);
  });

  it("reports the rows read as a lower bound, never a guessed total", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 5 }), ctx, sdk);

    expect(out.totalRows).toBe(5);
    expect(out.returnedRows).toBe(5);
    expect(out.truncated).toBe(true);
    expect(out.has_more).toBe(true);
    expect(out.nextCursor).toBe("5");
    expect(out.warnings[0]).toMatch(/totalRows is a lower bound/);
    expect(out.warnings[0]).toMatch(/countAllRows/);
  });

  it("gives one next-page hint, by cursor, and no offset hint", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 5 }), ctx, sdk);

    expect(out.nextOffset).toBeNull();
    expect(out.warnings.some((w) => /offset/.test(w))).toBe(false);
    expect(out.warnings.filter((w) => /nextCursor/.test(w))).toHaveLength(1);
    expect(text(out)).toContain('Use after: "5"');
    expect(text(out)).not.toMatch(/Next offset|Call again with offset/);
  });

  it("does not follow the cursor when Meta's page is shorter than asked", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 10 }), ctx, sdk);

    expect(getInsightsBreakdowns).toHaveBeenCalledOnce();
    expect(out.totalRows).toBe(6);
    expect(out.nextCursor).toBe("6");
  });

  it("is exact, with no hints, when the report fits the page", async () => {
    getInsightsBreakdowns = pagedService(50);
    mockResolveSessionServices.mockReturnValue({ metaInsightsService: { getInsightsBreakdowns } });

    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 50 }), ctx, sdk);

    expect(out.totalRows).toBe(18);
    expect(out.truncated).toBe(false);
    expect(out.warnings).toEqual([]);
    expect(text(out)).not.toContain("More results available");
  });
});

describe("meta_get_insights_breakdowns paging (countAllRows)", () => {
  let getInsightsBreakdowns: ReturnType<typeof pagedService>;

  beforeEach(() => {
    vi.clearAllMocks();
    getInsightsBreakdowns = pagedService(6);
    mockResolveSessionServices.mockReturnValue({
      metaInsightsService: { getInsightsBreakdowns },
    });
  });

  it("counts every row Meta has", async () => {
    const out = await getInsightsBreakdownsLogic(
      parse({ maxRows: 5, countAllRows: true }),
      ctx,
      sdk
    );

    expect(getInsightsBreakdowns).toHaveBeenCalledTimes(3);
    expect(getInsightsBreakdowns.mock.calls[0][1].limit).toBe(META_INSIGHTS_COUNT_MAX_ROWS);
    expect(getInsightsBreakdowns.mock.calls.map((c) => c[1].after)).toEqual([undefined, "6", "12"]);
    expect(out.totalRows).toBe(18);
    expect(out.previewRows).toHaveLength(5);
    expect(out.nextOffset).toBe(5);
    expect(out.nextCursor).toBeUndefined();
  });

  it("gives one next-page hint, by offset, while rows read remain", async () => {
    const out = await getInsightsBreakdownsLogic(
      parse({ maxRows: 5, countAllRows: true }),
      ctx,
      sdk
    );

    expect(out.warnings).toEqual(["More rows are available. Call again with offset 5."]);
    expect(text(out)).not.toContain("after");
    expect(text(out)).toContain("Showing 5 of 18 rows");
  });

  it("stops at the page budget and points at the cursor only once offsets run out", async () => {
    getInsightsBreakdowns.mockImplementation(async (_id: string, opts: { after?: string }) => ({
      data: [{ age: "18-24", gender: "female", impressions: "1" }],
      nextCursor: `c${Number((opts.after ?? "c0").slice(1)) + 1}`,
    }));

    const first = await getInsightsBreakdownsLogic(
      parse({ maxRows: 10, countAllRows: true }),
      ctx,
      sdk
    );
    expect(getInsightsBreakdowns).toHaveBeenCalledTimes(META_INSIGHTS_MAX_PAGES);
    expect(first.totalRows).toBe(META_INSIGHTS_MAX_PAGES);
    expect(first.truncated).toBe(true);
    expect(first.warnings[0]).toMatch(/totalRows is a lower bound/);
    expect(first.warnings.some((w) => w.includes("nextCursor"))).toBe(false);
    expect(text(first)).not.toContain("More results available");

    const last = await getInsightsBreakdownsLogic(
      parse({ maxRows: 10, offset: META_INSIGHTS_MAX_PAGES - 10, countAllRows: true }),
      ctx,
      sdk
    );
    expect(last.nextOffset).toBeNull();
    expect(last.truncated).toBe(true);
    expect(last.warnings.some((w) => w.includes("offset"))).toBe(false);
    expect(last.warnings.at(-1)).toMatch(/after set to nextCursor/);
    expect(text(last)).toContain(`Use after: "c${META_INSIGHTS_MAX_PAGES}"`);
  });
});

describe("meta_get_insights paging", () => {
  it("reads one page and reports the rows read as a lower bound", async () => {
    const pages = pagedService(6);
    const getInsights = vi.fn(async (id: string, opts: { limit?: number; after?: string }) => ({
      ...(await pages(id, opts)),
      summary: { impressions: "180" },
    }));
    mockResolveSessionServices.mockReturnValue({ metaInsightsService: { getInsights } });

    const out = await getInsightsLogic({ entityId: "act_123", maxRows: 10 } as any, ctx, sdk);

    expect(getInsights).toHaveBeenCalledOnce();
    expect(out.totalRows).toBe(6);
    expect(out.truncated).toBe(true);
    expect(out.nextOffset).toBeNull();
    expect(out.nextCursor).toBe("6");
    expect(out.summary).toEqual({ impressions: "180" });
    expect(out.warnings[0]).toMatch(/totalRows is a lower bound\.$/);
    expect(out.warnings.filter((w) => /nextCursor/.test(w))).toHaveLength(1);
  });
});
