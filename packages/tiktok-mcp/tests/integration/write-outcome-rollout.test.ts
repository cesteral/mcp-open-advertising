// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The other TikTok write tools that declare `writeOutcomeVersion` (#444): create,
 * delete, the Smart+ writes, report submit and the uploads (a table of the cases
 * every single write shares), then the bulk tools, adjust_bids and the
 * asynchronous campaign copy, each with its own cases. See
 * write-outcome-harness.ts for the transport. `tiktok_update_entity` is in
 * write-outcome.test.ts.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TIKTOK_RATE_LIMIT_PER_MINUTE = "1000";
  // Timing only: the copy task and video processing polls.
  process.env.TIKTOK_COPY_TASK_POLL_INTERVAL_MS = "1";
  process.env.TIKTOK_COPY_TASK_MAX_POLL_ATTEMPTS = "3";
  process.env.TIKTOK_VIDEO_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.TIKTOK_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS = "2";
});

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import {
  V,
  REQUEST_ID,
  TEST_ADVERTISER_ID as ADV,
  envelopeError,
  httpEnvelopeError,
  lostReply,
  okAnswer,
  outcomeOf,
  plainAnswer,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const WRITE_TOOLS = [
  "tiktok_adjust_bids",
  "tiktok_bulk_create_entities",
  "tiktok_bulk_update_entities",
  "tiktok_bulk_update_status",
  "tiktok_create_entity",
  "tiktok_create_smart_plus_entity",
  "tiktok_delete_entity",
  "tiktok_duplicate_entity",
  "tiktok_submit_report",
  "tiktok_update_entity",
  "tiktok_update_smart_plus_entity",
  "tiktok_update_smart_plus_status",
  "tiktok_upload_image",
  "tiktok_upload_video",
];

describe("every TikTok write tool declares the write outcome version", () => {
  it.each(WRITE_TOOLS)("%s", (name) => {
    const tool = allTools.find((t) => t.name === name) as any;
    expect(tool, name).toBeDefined();
    expect(tool.annotations.cesteral.writeOutcomeVersion).toBe(1);
    expect(tool.outputSchema.shape.writeOutcome).toBeDefined();
    expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
  });
});

// ─── The cases every single write shares ─────────────────────────────

interface SingleWrite {
  tool: string;
  args: Record<string, unknown>;
  /** The write's own request. */
  path: string;
  /** `data` that confirms the write. */
  confirmed: unknown;
  /** `data` of a code-0 answer that does not confirm it (undefined: no data at all). */
  unconfirmed: unknown;
  /** Media to fetch first (the uploads). */
  media?: { path: string; contentType: string };
  /** Whether a code-0 answer that does not confirm still returns normally. */
  unconfirmedReturns: boolean;
}

const SINGLE_WRITES: SingleWrite[] = [
  {
    tool: "tiktok_create_entity",
    args: {
      entityType: "campaign",
      advertiserId: ADV,
      data: { campaign_name: "c", objective_type: "TRAFFIC" },
    },
    path: `${V}/campaign/create/`,
    confirmed: { campaign_id: "1800000000000001" },
    unconfirmed: {},
    unconfirmedReturns: true,
  },
  {
    tool: "tiktok_create_smart_plus_entity",
    args: {
      entityType: "campaign",
      advertiserId: ADV,
      data: {
        campaign_name: "Summer Sale 2027",
        objective_type: "WEB_CONVERSIONS",
        sales_destination: "WEBSITE",
        budget_mode: "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
        budget: 100,
        operation_status: "DISABLE",
      },
    },
    path: `${V}/smart_plus/campaign/create/`,
    confirmed: { campaign_id: "1800000000000002" },
    unconfirmed: {},
    unconfirmedReturns: true,
  },
  {
    tool: "tiktok_update_smart_plus_entity",
    args: {
      entityType: "campaign",
      advertiserId: ADV,
      entityId: "1800000000000002",
      data: { campaign_name: "v2" },
    },
    path: `${V}/smart_plus/campaign/update/`,
    confirmed: { campaign_id: "1800000000000002" },
    unconfirmed: undefined,
    unconfirmedReturns: true,
  },
  {
    tool: "tiktok_delete_entity",
    args: { entityType: "campaign", advertiserId: ADV, entityIds: ["1800000000000001"] },
    path: `${V}/campaign/status/update/`,
    confirmed: {},
    unconfirmed: undefined,
    unconfirmedReturns: true,
  },
  {
    tool: "tiktok_submit_report",
    args: {
      advertiserId: ADV,
      dimensions: ["campaign_id", "stat_time_day"],
      metrics: ["impressions", "clicks"],
      datePreset: "LAST_7_DAYS",
    },
    path: `${V}/report/task/create/`,
    confirmed: { task_id: "7000000000000000009" },
    unconfirmed: {},
    unconfirmedReturns: true,
  },
  {
    tool: "tiktok_upload_image",
    args: { advertiserId: ADV, mediaUrl: "https://cdn.example.com/banner.png" },
    path: `${V}/file/image/ad/upload/`,
    confirmed: { image_id: "img-1", image_url: "https://p16.example/i" },
    unconfirmed: {},
    media: { path: "/banner.png", contentType: "image/png" },
    unconfirmedReturns: false,
  },
  {
    tool: "tiktok_upload_video",
    args: { advertiserId: ADV, mediaUrl: "https://cdn.example.com/spot.mp4" },
    path: `${V}/file/video/ad/upload/`,
    confirmed: [{ video_id: "v10033g50000" }],
    unconfirmed: [],
    media: { path: "/spot.mp4", contentType: "video/mp4" },
    unconfirmedReturns: false,
  },
];

describe.each(SINGLE_WRITES)("$tool write outcome (#444)", (w) => {
  const h = useHarness();
  const run = (extra: Record<string, unknown> = {}) => h.call(w.tool, { ...w.args, ...extra });
  const post = (respond: () => Response) => {
    if (w.media) {
      h.stub.route({
        method: "GET",
        host: "cdn.example.com",
        path: w.media.path,
        rawBody: Buffer.from("bytes", "latin1"),
        contentType: w.media.contentType,
      });
    }
    h.route({ method: "POST", path: w.path, respond });
  };

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await run({ advertiserId: "999" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write (SDK validation)", async () => {
    const { advertiserId: _omitted, ...rest } = w.args;
    const result = await h.call(w.tool, rest);

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown when the request times out, and is not re-sent", async () => {
    post(timeout);

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when TikTok applies the write and the reply is lost", async () => {
    const applied = { n: 0 };
    post(lostReply(applied));

    const result = await run();

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 5xx, which a POST never re-sends", async () => {
    post(httpEnvelopeError(503, 50000, "Service unavailable"));

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is refused, with envelope evidence, for a throttle code TikTok answers as HTTP 200 (#493)", async () => {
    post(envelopeError(40100, "Too frequent"));

    const result = await run();

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toEqual({
      kind: "upstream_envelope_rejection",
      httpStatus: 200,
      platformCode: 40100,
      message: "Too frequent",
    });
  });

  it.each([40102, 40104, 40105])(
    "is unknown for token code %i TikTok answers as HTTP 200 (#508)",
    async (code) => {
      post(envelopeError(code, "Access token problem"));

      const result = await run();

      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  );

  it("is unknown for a code with no cited basis that TikTok answers as HTTP 200", async () => {
    post(envelopeError(40002, "Parameter error"));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is refused, with TikTok's error body as evidence, on a real 4xx with a definitive code", async () => {
    post(httpEnvelopeError(401, 40105, "Invalid access token"));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_rejection",
      httpStatus: 401,
      platformCode: 40105,
    });
  });

  it("is unknown for a 4xx that is not TikTok's format, or whose code is not definitive", async () => {
    post(plainAnswer(400, "Bad Request"));
    expect(outcomeOf(await run()).state).toBe("unknown");

    post(httpEnvelopeError(400, 40002, "Parameter error"));
    expect(outcomeOf(await run()).state).toBe("unknown");
  });

  it("is unknown when the 200 body is not readable", async () => {
    post(unreadableAnswer);

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when TikTok answers code 0 without confirming the write", async () => {
    post(() =>
      Response.json({
        code: 0,
        message: "OK",
        ...(w.unconfirmed === undefined ? {} : { data: w.unconfirmed }),
      })
    );

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
    expect(Boolean(result.isError)).toBe(!w.unconfirmedReturns);
  });

  it("is applied on a confirmed success", async () => {
    post(okAnswer(w.confirmed));

    const result = await run();

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("applied");
    expect(outcome.version).toBe(1);
  });

  it("returns no outcome on a dry run", async () => {
    const result = await run({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("media that cannot be fetched is refused before any TikTok request", () => {
  const h = useHarness();

  it.each([
    ["tiktok_upload_image", "/banner.png"],
    ["tiktok_upload_video", "/spot.mp4"],
  ])("%s", async (tool, path) => {
    h.stub.route({ method: "GET", host: "cdn.example.com", path, status: 404, rawBody: "gone" });

    const result = await h.call(tool, {
      advertiserId: ADV,
      mediaUrl: `https://cdn.example.com${path}`,
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });
});

describe("a throttle TikTok answers as a 200 envelope", () => {
  const h = useHarness();
  const create = () =>
    h.call("tiktok_create_entity", {
      entityType: "campaign",
      advertiserId: ADV,
      data: { campaign_name: "c", objective_type: "TRAFFIC" },
    });

  it("is re-sent, and a re-sent write that then succeeds is applied", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: `${V}/campaign/create/`,
      respond: () =>
        n++ === 0
          ? envelopeError(40100, "Too frequent")()
          : okAnswer({ campaign_id: "1800000000000001" })(),
    });

    const result = await create();

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is refused when every attempt is throttled: TikTok documents a throttled call as not run (#493)", async () => {
    h.route({ method: "POST", path: `${V}/campaign/create/`, respond: envelopeError(40100) });

    const result = await create();

    expect(h.writes().length).toBeGreaterThan(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_envelope_rejection",
      platformCode: 40100,
    });
  });

  it("is unknown when the re-sent write fails with a code that has no basis", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: `${V}/campaign/create/`,
      respond: () => (n++ === 0 ? envelopeError(40100)() : envelopeError(40002)()),
    });

    const result = await create();

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("unknown");
  });
});

// ─── The bulk tools ──────────────────────────────────────────────────

describe("tiktok_bulk_update_status write outcome (#444)", () => {
  const h = useHarness();
  const IDS = ["1700000000000001", "1700000000000002"];
  const PATH = `${V}/adgroup/status/update/`;
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_bulk_update_status", {
      entityType: "adGroup",
      advertiserId: ADV,
      entityIds: IDS,
      operationStatus: "DISABLE",
      ...extra,
    });

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await run({ advertiserId: "999" });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write", async () => {
    const result = await h.call("tiktok_bulk_update_status", {
      entityType: "adGroup",
      advertiserId: ADV,
      operationStatus: "DISABLE",
    });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("states applied on every row and the batch when TikTok confirms", async () => {
    h.route({ method: "POST", path: PATH, respond: okAnswer({}) });

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it.each([
    ["a timeout", timeout],
    ["a 5xx", httpEnvelopeError(503, 50000)],
    ["an HTTP 200 envelope error", envelopeError(40002)],
    ["an unreadable body", unreadableAnswer],
    ["a plain 400", plainAnswer(400)],
  ])("is unknown on every row and the batch after %s", async (_label, respond) => {
    h.route({ method: "POST", path: PATH, respond });

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "unknown",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it.each([
    ["a real 4xx", httpEnvelopeError(401, 40105)],
    ["a throttle code answered as HTTP 200 on every attempt (#493)", envelopeError(40100)],
  ])(
    "states refused on the rows after %s, and unknown for the batch (evidence is per row)",
    async (_label, respond) => {
      h.route({ method: "POST", path: PATH, respond });

      const result = await run();

      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "refused",
        "refused",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  );

  it("is unknown when TikTok answers code 0 without a data object", async () => {
    h.route({
      method: "POST",
      path: PATH,
      respond: () => Response.json({ code: 0, message: "OK" }),
    });

    const result = await run();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "unknown",
      "unknown",
    ]);
    expect(result.structuredContent?.successCount).toBe(0);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("returns no outcome on a dry run", async () => {
    const result = await run({ dry_run: true });
    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("tiktok_update_smart_plus_status write outcome (#444)", () => {
  const h = useHarness();
  const PATH = `${V}/smart_plus/campaign/status/update/`;
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_update_smart_plus_status", {
      entityType: "campaign",
      advertiserId: ADV,
      entityIds: ["1800000000000001", "1800000000000002"],
      operationStatus: "DISABLE",
      ...extra,
    });

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await run({ advertiserId: "999" });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write", async () => {
    const result = await h.call("tiktok_update_smart_plus_status", {
      entityType: "campaign",
      advertiserId: ADV,
      operationStatus: "DISABLE",
    });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("is applied on a confirmed success", async () => {
    h.route({ method: "POST", path: PATH, respond: okAnswer({}) });

    const result = await run();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it.each([
    ["a timeout", timeout],
    ["a 5xx", httpEnvelopeError(503, 50000)],
    ["an HTTP 200 envelope error", envelopeError(40002)],
    ["an unreadable body", unreadableAnswer],
  ])("is unknown after %s", async (_label, respond) => {
    h.route({ method: "POST", path: PATH, respond });

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "unknown",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("states refused on the rows after a real 4xx, and unknown for the batch", async () => {
    h.route({ method: "POST", path: PATH, respond: httpEnvelopeError(401, 40102) });

    const result = await run();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "refused",
      "refused",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when TikTok answers code 0 without a data object", async () => {
    h.route({
      method: "POST",
      path: PATH,
      respond: () => Response.json({ code: 0, message: "OK" }),
    });

    const result = await run();

    expect(result.structuredContent?.successCount).toBe(0);
    expect(outcomeOf(result).state).toBe("unknown");
  });
});

describe("tiktok_bulk_create_entities write outcome (#444)", () => {
  const h = useHarness();
  const PATH = `${V}/campaign/create/`;
  const items = [
    { campaign_name: "a", objective_type: "TRAFFIC" },
    { campaign_name: "b", objective_type: "TRAFFIC" },
  ];
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_bulk_create_entities", {
      entityType: "campaign",
      advertiserId: ADV,
      items,
      ...extra,
    });
  const rowOutcomes = (r: { structuredContent?: Record<string, any> }) =>
    r.structuredContent?.results.map((x: any) => x.outcome);

  it("refuses an empty item before any TikTok write", async () => {
    const result = await run({ items: [{ campaign_name: "a" }, {}] });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write", async () => {
    const result = await h.call("tiktok_bulk_create_entities", {
      entityType: "campaign",
      advertiserId: ADV,
    });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await run({ advertiserId: "999" });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is applied when every row is created", async () => {
    h.route({ method: "POST", path: PATH, respond: okAnswer({ campaign_id: "1800000000000001" }) });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["applied", "applied"]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown for the batch, with each row stated, when the rows differ", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: PATH,
      respond: () =>
        n++ === 0
          ? okAnswer({ campaign_id: "1800000000000001" })()
          : httpEnvelopeError(401, 40105)(),
    });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["applied", "refused"]);
    expect(result.structuredContent?.successCount).toBe(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it.each([
    ["a timeout", timeout],
    ["a 5xx", httpEnvelopeError(503, 50000)],
    ["an HTTP 200 envelope error", envelopeError(40002)],
    ["an unreadable body", unreadableAnswer],
    ["a plain 400", plainAnswer(400)],
  ])("is unknown on every row after %s, and each row is sent once", async (_label, respond) => {
    h.route({ method: "POST", path: PATH, respond });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a row whose code-0 answer names no created id", async () => {
    h.route({ method: "POST", path: PATH, respond: okAnswer({}) });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(result.structuredContent?.successCount).toBe(0);
    expect(outcomeOf(result).state).toBe("unknown");
  });
});

describe("tiktok_bulk_update_entities write outcome (#444)", () => {
  const h = useHarness();
  const PATH = `${V}/campaign/update/`;
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_bulk_update_entities", {
      entityType: "campaign",
      advertiserId: ADV,
      items: [
        { entityId: "1800000000000001", data: { budget: 100 } },
        { entityId: "1800000000000002", data: { budget: 200 } },
      ],
      ...extra,
    });
  const rowOutcomes = (r: { structuredContent?: Record<string, any> }) =>
    r.structuredContent?.results.map((x: any) => x.outcome);

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await run({ advertiserId: "999" });
    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write", async () => {
    const result = await h.call("tiktok_bulk_update_entities", {
      entityType: "campaign",
      advertiserId: ADV,
    });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("is applied when every row is confirmed", async () => {
    h.route({ method: "POST", path: PATH, respond: okAnswer({ campaign_id: "x" }) });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["applied", "applied"]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown for the batch, with each row stated, when the rows differ", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: PATH,
      respond: () =>
        n++ === 0 ? okAnswer({ campaign_id: "x" })() : httpEnvelopeError(401, 40105)(),
    });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["applied", "refused"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it.each([
    ["a timeout", timeout],
    ["a 5xx", httpEnvelopeError(503, 50000)],
    ["an HTTP 200 envelope error", envelopeError(40002)],
    ["an unreadable body", unreadableAnswer],
  ])("is unknown on every row after %s", async (_label, respond) => {
    h.route({ method: "POST", path: PATH, respond });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a row whose code-0 answer carries no data", async () => {
    h.route({
      method: "POST",
      path: PATH,
      respond: () => Response.json({ code: 0, message: "OK" }),
    });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(result.structuredContent?.successCount).toBe(0);
  });
});

describe("tiktok_adjust_bids write outcome (#444)", () => {
  const h = useHarness();
  const AG1 = "1700000000000001";
  const AG2 = "1700000000000002";
  const GET_PATH = `${V}/adgroup/get/`;
  const UPDATE_PATH = `${V}/adgroup/update/`;
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_adjust_bids", {
      advertiserId: ADV,
      adjustments: [
        { adGroupId: AG1, bidPrice: 1.5 },
        { adGroupId: AG2, bidPrice: 2.5 },
      ],
      ...extra,
    });
  const rowOutcomes = (r: { structuredContent?: Record<string, any> }) =>
    r.structuredContent?.results.map((x: any) => x.outcome);
  const readRoute = () =>
    h.route({
      method: "GET",
      path: GET_PATH,
      respond: () =>
        okAnswer({
          list: [{ adgroup_id: AG1, bid_price: 1 }],
          page_info: { page: 1, page_size: 1, total_number: 1, total_page: 1 },
        })(),
    });

  it("refuses a mismatched account before any TikTok request", async () => {
    const result = await run({ advertiserId: "999" });
    expect(h.stub.requests.filter((r) => r.path.endsWith("/adgroup/get/"))).toHaveLength(0);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write", async () => {
    const result = await h.call("tiktok_adjust_bids", { advertiserId: ADV });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("is applied when every bid update is confirmed", async () => {
    readRoute();
    h.route({ method: "POST", path: UPDATE_PATH, respond: okAnswer({ adgroup_id: AG1 }) });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["applied", "applied"]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("states a refused row, and sends no write for it, when its read fails", async () => {
    h.route({ method: "GET", path: GET_PATH, respond: timeout });
    h.route({ method: "POST", path: UPDATE_PATH, respond: okAnswer({ adgroup_id: AG1 }) });

    const result = await run();

    expect(h.writes()).toHaveLength(0);
    expect(rowOutcomes(result)).toEqual(["refused", "refused"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it.each([
    ["a timeout", timeout],
    ["a 5xx", httpEnvelopeError(503, 50000)],
    ["an HTTP 200 envelope error", envelopeError(40002)],
    ["an unreadable body", unreadableAnswer],
  ])("is unknown on every row after %s", async (_label, respond) => {
    readRoute();
    h.route({ method: "POST", path: UPDATE_PATH, respond });

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("states a refused row after a real 4xx, and unknown for the batch", async () => {
    readRoute();
    h.route({ method: "POST", path: UPDATE_PATH, respond: httpEnvelopeError(401, 40105) });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["refused", "refused"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a row whose code-0 answer carries no data", async () => {
    readRoute();
    h.route({
      method: "POST",
      path: UPDATE_PATH,
      respond: () => Response.json({ code: 0, message: "OK" }),
    });

    const result = await run();

    expect(rowOutcomes(result)).toEqual(["unknown", "unknown"]);
    expect(result.structuredContent?.successCount).toBe(0);
  });
});

// ─── The asynchronous campaign copy ──────────────────────────────────

describe("tiktok_duplicate_entity write outcome (#444, #470)", () => {
  const h = useHarness();
  const SOURCE = "1800000000000001";
  const NEW_CAMPAIGN = "1800000000000099";
  const TASK = "1900000000000001";
  const CREATE = `${V}/campaign/copy/task/create/`;
  const CHECK = `${V}/campaign/copy/task/check/`;
  const run = (extra: Record<string, unknown> = {}) =>
    h.call("tiktok_duplicate_entity", {
      entityType: "campaign",
      advertiserId: ADV,
      entityId: SOURCE,
      ...extra,
    });
  const accepted = () =>
    h.route({
      method: "POST",
      path: CREATE,
      respond: okAnswer({ task_id: TASK, adgroup_error_list: [] }),
    });
  const checks = (respond: () => Response) => h.route({ method: "GET", path: CHECK, respond });
  const success = {
    task_status: "SUCCESS",
    task_info: { total_ad_count: 1, success_ad_count: 1 },
    task_result: { campaign_id: NEW_CAMPAIGN, campaign_name: "COPIED_c" },
  };

  it("refuses an ad group, which TikTok cannot copy, before any request", async () => {
    const result = await h.call("tiktok_duplicate_entity", {
      entityType: "adGroup",
      advertiserId: ADV,
      entityId: SOURCE,
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a mismatched account and a missing argument before any request", async () => {
    const mismatched = await run({ advertiserId: "999" });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched).evidence).toMatchObject({ kind: "pre_dispatch" });

    const missing = await h.call("tiktok_duplicate_entity", {
      entityType: "campaign",
      advertiserId: ADV,
    });
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(missing).state).toBe("refused");
  });

  it("is applied, naming the copy task, when the task succeeds", async () => {
    accepted();
    checks(okAnswer(success));

    const result = await run();

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: TASK });
  });

  it("is unknown when the create request times out, and is not re-sent", async () => {
    h.route({ method: "POST", path: CREATE, respond: timeout });

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when TikTok accepts the task and the reply is lost", async () => {
    const applied = { n: 0 };
    h.route({ method: "POST", path: CREATE, respond: lostReply(applied) });

    const result = await run();

    expect(applied.n).toBe(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 5xx, an HTTP 200 envelope error, an unreadable body and a plain 400", async () => {
    for (const respond of [
      httpEnvelopeError(503, 50000),
      envelopeError(40002),
      unreadableAnswer,
      plainAnswer(400),
    ]) {
      h.route({ method: "POST", path: CREATE, respond });
      expect(outcomeOf(await run()).state).toBe("unknown");
    }
    expect(h.writes()).toHaveLength(4); // one request each, never re-sent
  });

  it("is refused, with evidence, on a real 4xx to the create request", async () => {
    h.route({ method: "POST", path: CREATE, respond: httpEnvelopeError(401, 40105) });

    const result = await run();

    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "upstream_rejection", httpStatus: 401 });
  });

  it("is refused, with envelope evidence, when the create request is throttled as HTTP 200 (#493)", async () => {
    h.route({ method: "POST", path: CREATE, respond: envelopeError(40100, "Too frequent") });

    const result = await run();

    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.operationId).toBe(REQUEST_ID);
    expect(outcome.evidence).toEqual({
      kind: "upstream_envelope_rejection",
      httpStatus: 200,
      platformCode: 40100,
      message: "Too frequent",
    });
  });

  it("is unknown when the create request gets a token code as HTTP 200 (#508)", async () => {
    h.route({ method: "POST", path: CREATE, respond: envelopeError(40105) });

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when TikTok starts no task (ad group errors): no copy is shown to exist or not", async () => {
    h.route({
      method: "POST",
      path: CREATE,
      respond: okAnswer({
        task_id: "",
        adgroup_error_list: [{ adgroup_id: "1", error_message: "bad" }],
      }),
    });

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown, naming the task, when the task fails", async () => {
    accepted();
    checks(
      okAnswer({
        task_status: "FAILURE",
        task_result: { campaign_error_infos: [{ error_message: "nope" }] },
      })
    );

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result)).toMatchObject({ state: "unknown", operationId: TASK });
  });

  it("is unknown, naming the task, when the task has not finished within the poll limit", async () => {
    accepted();
    checks(okAnswer({ task_status: "RUNNING" }));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result)).toMatchObject({ state: "unknown", operationId: TASK });
  });

  it("is unknown, never refused, when a check of an accepted task fails with a definitive 4xx", async () => {
    accepted();
    checks(httpEnvelopeError(401, 40105));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result)).toMatchObject({ state: "unknown", operationId: TASK });
  });

  it("is unknown when a check times out or its body is unreadable", async () => {
    accepted();
    checks(timeout);
    expect(outcomeOf(await run()).state).toBe("unknown");

    checks(unreadableAnswer);
    expect(outcomeOf(await run()).state).toBe("unknown");
  });

  it("returns no outcome on a dry run", async () => {
    const result = await run({ dry_run: true });
    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});
