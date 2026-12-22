// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The rest of Snapchat's write tools state what their write did (#422, #444):
 * delete, the bulk tools, `adjust_bids`, `submit_report` and the two media
 * uploads. The single-entity tools are in write-outcome.test.ts, and the
 * transport is write-outcome-harness.ts (only `fetch` is replaced).
 *
 * There is no grounded definitive-rejection set for Snapchat (see
 * docs/write-outcome.md), so no upstream 4xx is `refused`.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.SNAPCHAT_RATE_LIMIT_PER_MINUTE = "1000";
  process.env.SNAPCHAT_VIDEO_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.SNAPCHAT_IMAGE_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.SNAPCHAT_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS = "2";
  process.env.SNAPCHAT_IMAGE_UPLOAD_MAX_POLL_ATTEMPTS = "2";
});

import { adjustBidsTool } from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import { bulkCreateEntitiesTool } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesTool } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { bulkUpdateStatusTool } from "../../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { createEntityTool } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { deleteEntityTool } from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { duplicateEntityTool } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { submitReportTool } from "../../src/mcp-server/tools/definitions/submit-report.tool.js";
import { updateEntityTool } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { uploadImageTool } from "../../src/mcp-server/tools/definitions/upload-image.tool.js";
import { uploadVideoTool } from "../../src/mcp-server/tools/definitions/upload-video.tool.js";
import {
  ACCOUNT,
  CAMP,
  CAMP_2,
  REQUEST_ID,
  SQUAD,
  lostReply,
  okAnswer,
  outcomeOf,
  plainAnswer,
  snapError,
  squadEntity,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const CAMPAIGNS_PATH = `/v1/adaccounts/${ACCOUNT}/campaigns`;

/** Snapchat's answer to a collection write that echoes every item as confirmed. */
const echoConfirmed =
  (responseKey: string, entityKey: string, statusOf: (i: number) => string = () => "SUCCESS") =>
  (req: { body: unknown }) => {
    const items = (req.body as Record<string, Record<string, unknown>[]>)[responseKey] ?? [];
    return new Response(
      JSON.stringify({
        request_status: "SUCCESS",
        request_id: REQUEST_ID,
        [responseKey]: items.map((item, i) =>
          statusOf(i) === "SUCCESS"
            ? { sub_request_status: "SUCCESS", [entityKey]: { id: `id-${i}`, ...item } }
            : {
                sub_request_status: statusOf(i),
                sub_request_error_reason: "rejected",
              }
        ),
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

describe("every Snapchat write tool declares the write outcome (#444)", () => {
  const tools = [
    adjustBidsTool,
    bulkCreateEntitiesTool,
    bulkUpdateEntitiesTool,
    bulkUpdateStatusTool,
    createEntityTool,
    deleteEntityTool,
    duplicateEntityTool,
    submitReportTool,
    updateEntityTool,
    uploadImageTool,
    uploadVideoTool,
  ];

  it.each(tools.map((t) => [t.name, t] as const))(
    "%s declares writeOutcomeVersion 1, an output field and the untrusted path",
    (_name, tool) => {
      expect(
        (tool.annotations.cesteral as { writeOutcomeVersion?: number }).writeOutcomeVersion
      ).toBe(1);
      expect(tool.outputSchema.shape.writeOutcome).toBeDefined();
      expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
    }
  );
});

describe("snapchat_delete_entity write outcome (#444)", () => {
  const h = useHarness();
  const del = (entityIds: string[] = [CAMP], extra: Record<string, unknown> = {}) =>
    h.call("snapchat_delete_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      entityIds,
      ...extra,
    });
  const deleteRoute = (id: string, respond: () => Response) =>
    h.route({ method: "DELETE", path: `/v1/campaigns/${id}`, respond });
  const deleted = okAnswer({ request_status: "SUCCESS", request_id: REQUEST_ID });

  it("refuses a mismatched account before any DELETE", async () => {
    const result = await del([CAMP], { adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("refuses a missing required argument before any DELETE (SDK validation)", async () => {
    const result = await h.call("snapchat_delete_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
    });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("refuses when the confirmation is declined, before any DELETE", async () => {
    const prior = process.env.MCP_ELICIT_DESTRUCTIVE;
    delete process.env.MCP_ELICIT_DESTRUCTIVE; // no skip, and no channel to ask: declined
    try {
      const result = await del();

      expect(result.structuredContent?.confirmed).toBe(false);
      expect(h.writes()).toHaveLength(0);
      expect(outcomeOf(result)).toMatchObject({
        state: "refused",
        evidence: { kind: "pre_dispatch" },
      });
    } finally {
      process.env.MCP_ELICIT_DESTRUCTIVE = prior;
    }
  });

  it("is applied on a confirmed delete, and a row's outcome says so", async () => {
    deleteRoute(CAMP, deleted);

    const result = await del();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.results).toEqual([
      { entityId: CAMP, success: true, outcome: "applied" },
    ]);
    expect(outcomeOf(result)).toMatchObject({ state: "applied" });
  });

  it("is unknown when a 200 does not state request_status SUCCESS", async () => {
    deleteRoute(CAMP, okAnswer({}));

    const result = await del();

    expect(result.structuredContent?.results[0]).toMatchObject({
      success: false,
      outcome: "unknown",
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a timeout and for a lost reply, and the row says so", async () => {
    for (const respond of [timeout, lostReply({ n: 0 })]) {
      deleteRoute(CAMP, respond);

      const result = await del();

      expect(result.structuredContent?.results[0]).toMatchObject({ outcome: "unknown" });
      expect(outcomeOf(result).state).toBe("unknown");
      expect(outcomeOf(result).evidence).toBeUndefined();
    }
  });

  it("is unknown for a Snapchat 4xx, a proxy's 4xx and an unreadable 200", async () => {
    for (const respond of [snapError(400), plainAnswer(400), unreadableAnswer]) {
      deleteRoute(CAMP, respond);

      const result = await del();

      expect(result.structuredContent?.results[0]).toMatchObject({ outcome: "unknown" });
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("is unknown when a re-sent DELETE ends in a 404: the first attempt may have deleted it", async () => {
    let answers = 0;
    deleteRoute(CAMP, () =>
      ++answers === 1 ? snapError(503, "Unavailable")() : snapError(404, "Not found")()
    );

    const result = await del();

    expect(h.writes()).toHaveLength(2);
    expect(result.structuredContent?.results[0]).toMatchObject({ outcome: "unknown" });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is refused for a row whose ownership read failed: its DELETE was never sent", async () => {
    h.route({ method: "GET", path: `/v1/campaigns/${CAMP}`, respond: plainAnswer(404, "no") });

    const result = await del();

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.results[0]).toMatchObject({
      success: false,
      outcome: "refused",
    });
    // A batch whose rows were all refused is still unknown at batch level.
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a mixed batch, and each row says which one applied", async () => {
    deleteRoute(CAMP, deleted);
    deleteRoute(CAMP_2, timeout);

    const result = await del([CAMP, CAMP_2]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("states no outcome on a dry run", async () => {
    const result = await del([CAMP], { dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("snapchat_bulk_create_entities write outcome (#444)", () => {
  const h = useHarness();
  const items = [
    { name: "A", status: "PAUSED", daily_budget_micro: 1_000_000 },
    { name: "B", status: "PAUSED", daily_budget_micro: 2_000_000 },
  ];
  const bulk = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_bulk_create_entities", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      items,
      ...extra,
    });
  const postRoute = (respond: (req: any) => Response) =>
    h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

  it("refuses an empty item before any Snapchat write, with evidence", async () => {
    const result = await bulk({ items: [{}] });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("refuses a mismatched account and a missing argument before any write", async () => {
    const mismatched = await bulk({ adAccountId: "someone-elses-account" });
    const missing = await h.call("snapchat_bulk_create_entities", { entityType: "campaign" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched).state).toBe("refused");
    expect(outcomeOf(missing).state).toBe("refused");
  });

  it("is applied, row by row, when Snapchat confirms every sub-request", async () => {
    postRoute(echoConfirmed("campaigns", "campaign") as any);

    const result = await bulk();

    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.results.map((r: any) => [r.success, r.outcome])).toEqual([
      [true, "applied"],
      [true, "applied"],
    ]);
    expect(outcomeOf(result)).toMatchObject({ state: "applied" });
  });

  it("is unknown for a mixed batch: the rows say which applied", async () => {
    postRoute(
      echoConfirmed("campaigns", "campaign", (i) => (i === 1 ? "ERROR" : "SUCCESS")) as any
    );

    const result = await bulk();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a row with no status or no entity, and for a missing row", async () => {
    postRoute(() =>
      okAnswer({
        request_status: "SUCCESS",
        campaigns: [{ campaign: { id: "x" } }],
      })()
    );

    const result = await bulk();

    expect(result.structuredContent?.results.map((r: any) => [r.success, r.outcome])).toEqual([
      [false, "unknown"],
      [false, "unknown"],
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the request times out, and it is never re-sent", async () => {
    postRoute(timeout);

    const result = await bulk();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when Snapchat applies the batch and the reply is lost", async () => {
    const applied = { n: 0 };
    postRoute(lostReply(applied));

    const result = await bulk();

    expect(applied.n).toBe(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 5xx (never re-sent), a Snapchat 4xx, a proxy's 4xx and an unreadable 200", async () => {
    for (const [respond, sent] of [
      [snapError(503), 1],
      [snapError(400), 1],
      [plainAnswer(400), 1],
      [unreadableAnswer, 1],
    ] as const) {
      const before = h.writes().length;
      postRoute(respond);

      const result = await bulk();

      expect(h.writes().length - before).toBe(sent);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });
});

describe("snapchat_bulk_update_entities write outcome (#444)", () => {
  const h = useHarness();
  const items = [
    { entityId: CAMP, data: { name: "A" } },
    { entityId: CAMP_2, data: { name: "B" } },
  ];
  const bulk = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_bulk_update_entities", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      items,
      ...extra,
    });
  const putRoute = (respond: (req: any) => Response) =>
    h.route({ method: "PUT", path: CAMPAIGNS_PATH, respond });

  it("refuses a mismatched account and a missing argument before any write", async () => {
    const mismatched = await bulk({ adAccountId: "someone-elses-account" });
    const missing = await h.call("snapchat_bulk_update_entities", { entityType: "campaign" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
    expect(outcomeOf(missing).state).toBe("refused");
  });

  it("is applied when Snapchat confirms every sub-request", async () => {
    putRoute(echoConfirmed("campaigns", "campaign") as any);

    const result = await bulk();

    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown for a mixed batch, with a refused-looking row never claimed", async () => {
    putRoute(
      echoConfirmed("campaigns", "campaign", (i) => (i === 0 ? "FAILED" : "SUCCESS")) as any
    );

    const result = await bulk();

    expect(result.structuredContent?.results.map((r: any) => [r.success, r.outcome])).toEqual([
      [false, "unknown"],
      [true, "applied"],
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the PUT times out, and its reply lost", async () => {
    for (const respond of [timeout, lostReply({ n: 0 })]) {
      putRoute(respond);

      const result = await bulk();

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("is unknown for a Snapchat 4xx, a proxy's 4xx and an unreadable 200", async () => {
    for (const respond of [snapError(400), plainAnswer(400), unreadableAnswer]) {
      putRoute(respond);

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(outcomeOf(result).evidence).toBeUndefined();
    }
  });

  describe("a batch split into one PUT per parent", () => {
    const SQUAD_2 = "5e7f0a1b-0000-4000-8000-0000000000a2";
    const squadItems = [
      { entityId: SQUAD, data: { name: "A" } },
      { entityId: SQUAD_2, data: { name: "B" } },
    ];
    const squadBulk = () =>
      h.call("snapchat_bulk_update_entities", {
        entityType: "adGroup",
        adAccountId: ACCOUNT,
        items: squadItems,
      });
    const squadRoutes = (second: (req: any) => Response) => {
      h.route({
        method: "GET",
        path: `/v1/adsquads/${SQUAD_2}`,
        response: {
          request_status: "SUCCESS",
          adsquads: [{ sub_request_status: "SUCCESS", adsquad: squadEntity(SQUAD_2, CAMP_2) }],
        },
      });
      h.route({
        method: "PUT",
        path: `/v1/campaigns/${CAMP}/adsquads`,
        respond: echoConfirmed("adsquads", "adsquad") as any,
      });
      h.route({ method: "PUT", path: `/v1/campaigns/${CAMP_2}/adsquads`, respond: second });
    };

    it("keeps the rows an earlier request applied when a later one fails", async () => {
      squadRoutes(timeout);

      const result = await squadBulk();

      expect(h.writes()).toHaveLength(2);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.results.map((r: any) => [r.success, r.outcome])).toEqual([
        [true, "applied"],
        [false, "unknown"],
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is applied when both requests are confirmed", async () => {
      squadRoutes(echoConfirmed("adsquads", "adsquad") as any);

      const result = await squadBulk();

      expect(h.writes()).toHaveLength(2);
      expect(outcomeOf(result).state).toBe("applied");
    });
  });
});

describe("snapchat_bulk_update_status write outcome (#444)", () => {
  const h = useHarness();
  const status = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_bulk_update_status", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      entityIds: [CAMP, CAMP_2],
      operationStatus: "PAUSED",
      ...extra,
    });
  const putRoute = (respond: (req: any) => Response) =>
    h.route({ method: "PUT", path: CAMPAIGNS_PATH, respond });

  it("refuses a mismatched account and a missing argument before any write", async () => {
    const mismatched = await status({ adAccountId: "someone-elses-account" });
    const missing = await h.call("snapchat_bulk_update_status", { entityType: "campaign" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
    expect(outcomeOf(missing).state).toBe("refused");
  });

  it("is applied when Snapchat confirms every sub-request", async () => {
    putRoute(echoConfirmed("campaigns", "campaign") as any);

    const result = await status();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown for a mixed batch, a timeout, a lost reply and an unreadable 200", async () => {
    putRoute(echoConfirmed("campaigns", "campaign", (i) => (i === 1 ? "ERROR" : "SUCCESS")) as any);
    const mixed = await status();
    expect(mixed.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(mixed).state).toBe("unknown");

    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      unreadableAnswer,
      snapError(400),
      plainAnswer(502),
    ]) {
      putRoute(respond);
      expect(outcomeOf(await status()).state).toBe("unknown");
    }
  });
});

describe("snapchat_adjust_bids write outcome (#444)", () => {
  const h = useHarness();
  const adjust = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_adjust_bids", {
      adAccountId: ACCOUNT,
      adjustments: [{ adGroupId: SQUAD, bidPrice: 1.5 }],
      ...extra,
    });
  const putRoute = (respond: (req: any) => Response) =>
    h.route({ method: "PUT", path: `/v1/campaigns/${CAMP}/adsquads`, respond });

  it("refuses a mismatched account and a missing argument before any request", async () => {
    const mismatched = await adjust({ adAccountId: "someone-elses-account" });
    const missing = await h.call("snapchat_adjust_bids", { adAccountId: ACCOUNT });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
    expect(outcomeOf(missing).state).toBe("refused");
  });

  it("is applied when the bid update is confirmed", async () => {
    putRoute(echoConfirmed("adsquads", "adsquad") as any);

    const result = await adjust();

    expect(result.structuredContent?.results).toEqual([
      {
        adGroupId: SQUAD,
        success: true,
        previousBid: 1,
        newBid: 1.5,
        changed: [{ field: "bid_micro", previous: 1_000_000, new: 1_500_000 }],
        outcome: "applied",
      },
    ]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is refused for a row whose read failed: no update was sent", async () => {
    h.route({ method: "GET", path: `/v1/adsquads/${SQUAD}`, respond: plainAnswer(404, "no") });

    const result = await adjust();

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.results[0]).toMatchObject({
      success: false,
      outcome: "refused",
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for an update that times out, loses its reply or is not confirmed", async () => {
    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      snapError(400),
      plainAnswer(400),
      unreadableAnswer,
      okAnswer({ request_status: "SUCCESS", adsquads: [{ sub_request_status: "ERROR" }] }),
    ]) {
      putRoute(respond);

      const result = await adjust();

      expect(result.structuredContent?.results[0]).toMatchObject({
        success: false,
        outcome: "unknown",
      });
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });
});

describe("snapchat_submit_report write outcome (#444)", () => {
  const h = useHarness();
  const args = {
    adAccountId: ACCOUNT,
    fields: ["impressions", "spend"],
    startTime: "2026-03-01T00:00:00Z",
    endTime: "2026-03-02T00:00:00Z",
    granularity: "DAY",
  };
  const submit = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_submit_report", { ...args, ...extra });
  const statsRoute = (respond: () => Response) =>
    h.route({ method: "GET", path: `/v1/adaccounts/${ACCOUNT}/stats`, respond });
  const accepted = okAnswer({
    request_status: "SUCCESS",
    request_id: REQUEST_ID,
    async_stats_reports: [{ async_stats_report: { report_run_id: "run-1" } }],
  });

  it("refuses a time that is not on the hour before any request", async () => {
    const result = await submit({ startTime: "2026-03-01T00:30:00Z" });

    expect(result.isError).toBe(true);
    expect(h.trail().filter((t) => t.includes("/stats"))).toEqual([]);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("refuses a mismatched account and a missing argument before any request", async () => {
    const mismatched = await submit({ adAccountId: "someone-elses-account" });
    const missing = await h.call("snapchat_submit_report", { adAccountId: ACCOUNT });

    expect(h.trail().filter((t) => t.includes("/stats"))).toEqual([]);
    expect(outcomeOf(mismatched).state).toBe("refused");
    expect(outcomeOf(missing)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is applied when Snapchat names the report run, with its request id", async () => {
    statsRoute(accepted);

    const result = await submit();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.taskId).toBe("run-1");
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
  });

  it("is unknown when the answer names no report run, keeping the request id", async () => {
    statsRoute(okAnswer({ request_status: "SUCCESS", request_id: REQUEST_ID }));

    const result = await submit();

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown for a timeout, a lost reply, a Snapchat 4xx, a proxy's 4xx and an unreadable 200", async () => {
    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      snapError(400),
      plainAnswer(400),
      unreadableAnswer,
    ]) {
      statsRoute(respond);

      const result = await submit();

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("is unknown for a 5xx the client re-sends: a duplicate report job may exist", async () => {
    let answers = 0;
    statsRoute(() => {
      answers++;
      return snapError(503, "Unavailable")();
    });

    const result = await submit();

    expect(answers).toBeGreaterThan(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("states no outcome on a dry run", async () => {
    const result = await submit({ dry_run: true });

    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe.each([
  { tool: "snapchat_upload_image", type: "IMAGE", file: "hero.png", contentType: "image/png" },
  { tool: "snapchat_upload_video", type: "VIDEO", file: "spot.mp4", contentType: "video/mp4" },
])("$tool write outcome (#444)", ({ tool, type, file, contentType }) => {
  const h = useHarness();
  const MEDIA_HOST = "cdn.example.com";
  const MEDIA_ID = "media-0001";
  const upload = (extra: Record<string, unknown> = {}) =>
    h.call(tool, {
      adAccountId: ACCOUNT,
      mediaUrl: `https://${MEDIA_HOST}/${file}`,
      name: "Hero",
      ...extra,
    });
  const createRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: `/v1/adaccounts/${ACCOUNT}/media`, respond });
  const uploadRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: `/v1/media/${MEDIA_ID}/upload`, respond });
  const pollRoute = (mediaStatus: string) =>
    h.route({
      method: "GET",
      path: `/v1/media/${MEDIA_ID}`,
      response: {
        request_status: "SUCCESS",
        media: [
          { sub_request_status: "SUCCESS", media: { id: MEDIA_ID, media_status: mediaStatus } },
        ],
      },
    });
  const created = okAnswer({
    request_status: "SUCCESS",
    request_id: REQUEST_ID,
    media: [
      { sub_request_status: "SUCCESS", media: { id: MEDIA_ID, media_status: "PENDING_UPLOAD" } },
    ],
  });
  const uploaded = okAnswer({ request_status: "SUCCESS" });

  const setUp = () => {
    h.stub.route({
      method: "GET",
      host: MEDIA_HOST,
      path: `/${file}`,
      rawBody: Buffer.from("bytes"),
      contentType,
    });
  };
  const requestsToSnap = () => h.trail().filter((t) => !t.endsWith("/v1/me"));

  it("refuses a mismatched account and a missing argument before any request", async () => {
    setUp();
    const mismatched = await upload({ adAccountId: "someone-elses-account" });
    const missing = await h.call(tool, { adAccountId: ACCOUNT });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(mismatched)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
    expect(outcomeOf(missing)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is refused when the file cannot be downloaded: nothing reached Snapchat", async () => {
    h.stub.route({
      method: "GET",
      host: MEDIA_HOST,
      path: `/${file}`,
      status: 404,
      rawBody: "gone",
      contentType: "text/plain",
    });

    const result = await upload();

    expect(result.isError).toBe(true);
    expect(requestsToSnap()).toEqual([]);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is applied when the media is confirmed and READY, with the create request's id", async () => {
    setUp();
    createRoute(created);
    uploadRoute(uploaded);
    pollRoute("READY");

    const result = await upload();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.mediaId).toBe(MEDIA_ID);
    expect(h.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /v1/adaccounts/${ACCOUNT}/media`,
      `POST /v1/media/${MEDIA_ID}/upload`,
    ]);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
  });

  it("is unknown when the media create times out, loses its reply, or is not confirmed", async () => {
    setUp();
    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      snapError(400),
      plainAnswer(400),
      unreadableAnswer,
      okAnswer({ request_status: "SUCCESS", request_id: REQUEST_ID, media: [] }),
    ]) {
      createRoute(respond);

      const result = await upload();

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("never re-sends the media create after a 5xx", async () => {
    setUp();
    let answers = 0;
    createRoute(() => {
      answers++;
      return snapError(503, "Unavailable")();
    });

    const result = await upload();

    expect(answers).toBe(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the upload step fails after the media was created", async () => {
    setUp();
    createRoute(created);
    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      snapError(503),
      snapError(400),
      plainAnswer(400),
      unreadableAnswer,
    ]) {
      uploadRoute(respond);

      const result = await upload();

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("is unknown when the media is created and sent but processing fails", async () => {
    setUp();
    createRoute(created);
    uploadRoute(uploaded);
    pollRoute("FAILED");

    const result = await upload();

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown when the media never reaches READY, and says so", async () => {
    setUp();
    createRoute(created);
    uploadRoute(uploaded);
    pollRoute("PENDING");

    const result = await upload();

    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
    if (type === "VIDEO") {
      // The video tool returns the media id so the caller can check it later.
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.mediaId).toBe(MEDIA_ID);
    } else {
      expect(result.isError).toBe(true);
    }
  });

  it("states no outcome on a dry run", async () => {
    const result = await upload({ dry_run: true });

    expect(requestsToSnap()).toEqual([]);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});
