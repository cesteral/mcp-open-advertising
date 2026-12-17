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
import { META_INSIGHTS_MAX_PAGES } from "../../src/mcp-server/tools/utils/insights-view.js";

const ctx = { requestId: "req-1", timestamp: new Date().toISOString(), operation: "test" } as any;
const sdk = { sessionId: "s-1" } as any;

/** An age x gender report: 6 x 3 = 18 rows. */
const ALL_ROWS = ["18-24", "25-34", "35-44", "45-54", "55-64", "65+"].flatMap((age) =>
  ["female", "male", "unknown"].map((gender) => ({ age, gender, impressions: "10" }))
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

describe("meta_get_insights_breakdowns paging", () => {
  let getInsightsBreakdowns: ReturnType<typeof pagedService>;

  beforeEach(() => {
    vi.clearAllMocks();
    getInsightsBreakdowns = pagedService(6);
    mockResolveSessionServices.mockReturnValue({
      metaInsightsService: { getInsightsBreakdowns },
    });
  });

  it("summary mode counts every row Meta has, not the first page", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 5 }), ctx, sdk);

    expect(getInsightsBreakdowns).toHaveBeenCalledTimes(3);
    expect(getInsightsBreakdowns.mock.calls.map((c) => c[1].after)).toEqual([undefined, "6", "12"]);
    expect(out.totalRows).toBe(18);
    expect(out.totalCount).toBe(18);
    expect(out.previewRows).toHaveLength(5);
    expect(out.nextOffset).toBe(5);
    expect(out.truncated).toBe(true);
    expect(out.nextCursor).toBeUndefined();
    expect(out.has_more).toBe(false);
  });

  it("gives one next-page hint, by offset, while fetched rows remain", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 5 }), ctx, sdk);
    const text = (getInsightsBreakdownsResponseFormatter(out)[0] as any).text as string;

    expect(out.warnings).toEqual(["More rows are available. Call again with offset 5."]);
    expect(text).not.toContain("after");
    expect(text).toContain("Showing 5 of 18 rows");
  });

  it("reports no more rows on the last offset page", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ maxRows: 5, offset: 15 }), ctx, sdk);
    const text = (getInsightsBreakdownsResponseFormatter(out)[0] as any).text as string;

    expect(out.previewRows).toHaveLength(3);
    expect(out.nextOffset).toBeNull();
    expect(out.truncated).toBe(false);
    expect(out.warnings).toEqual([]);
    expect(text).not.toContain("More results available");
  });

  it("marks totalRows a lower bound and points at the cursor only once offsets run out", async () => {
    // Meta never ends: every page has a cursor, so the page budget stops the walk.
    getInsightsBreakdowns.mockImplementation(async (_id: string, opts: { after?: string }) => ({
      data: [{ age: "18-24", gender: "female", impressions: "1" }],
      nextCursor: `c${Number((opts.after ?? "c0").slice(1)) + 1}`,
    }));

    const first = await getInsightsBreakdownsLogic(parse({ maxRows: 10 }), ctx, sdk);
    expect(getInsightsBreakdowns).toHaveBeenCalledTimes(META_INSIGHTS_MAX_PAGES);
    expect(first.totalRows).toBe(META_INSIGHTS_MAX_PAGES);
    expect(first.nextCursor).toBe(`c${META_INSIGHTS_MAX_PAGES}`);
    expect(first.truncated).toBe(true);
    expect(first.warnings[0]).toMatch(/totalRows is a lower bound/);
    expect(first.warnings.some((w) => w.includes("nextCursor"))).toBe(false);
    expect((getInsightsBreakdownsResponseFormatter(first)[0] as any).text).not.toContain(
      "More results available"
    );

    getInsightsBreakdowns.mockClear();
    const last = await getInsightsBreakdownsLogic(
      parse({ maxRows: 10, offset: META_INSIGHTS_MAX_PAGES - 10 }),
      ctx,
      sdk
    );
    expect(last.nextOffset).toBeNull();
    expect(last.truncated).toBe(true);
    expect(last.warnings.some((w) => w.includes("offset"))).toBe(false);
    expect(last.warnings.at(-1)).toMatch(/after set to nextCursor/);
    expect((getInsightsBreakdownsResponseFormatter(last)[0] as any).text).toContain(
      `Use after: "c${META_INSIGHTS_MAX_PAGES}"`
    );
  });

  it("starts the walk from the caller's cursor", async () => {
    const out = await getInsightsBreakdownsLogic(parse({ after: "12" }), ctx, sdk);

    expect(getInsightsBreakdowns.mock.calls[0][1].after).toBe("12");
    expect(out.totalRows).toBe(6);
    expect(out.nextCursor).toBeUndefined();
  });
});

describe("meta_get_insights paging", () => {
  it("counts every page and keeps the first page's summary", async () => {
    const pages = pagedService(6);
    const getInsights = vi.fn(async (id: string, opts: { limit?: number; after?: string }) => ({
      ...(await pages(id, opts)),
      summary: opts.after ? undefined : { impressions: "180" },
    }));
    mockResolveSessionServices.mockReturnValue({ metaInsightsService: { getInsights } });

    const out = await getInsightsLogic({ entityId: "act_123" } as any, ctx, sdk);

    expect(getInsights).toHaveBeenCalledTimes(3);
    expect(out.totalRows).toBe(18);
    expect(out.summary).toEqual({ impressions: "180" });
    expect(out.nextCursor).toBeUndefined();
  });
});
