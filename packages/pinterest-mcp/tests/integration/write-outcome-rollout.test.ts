// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The remaining write tools state what their write did (#422, #444): the bulk
 * and delete tools (a row each), `pinterest_adjust_bids`,
 * `pinterest_submit_report` and the multi-step `pinterest_upload_video`.
 *
 * There is no grounded definitive-rejection set for Pinterest (see
 * docs/write-outcome.md): a row or call that reached Pinterest and failed is
 * `unknown`, and the only refusals are checks that ran before any request left.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.PINTEREST_RATE_LIMIT_PER_MINUTE = "1000";
  process.env.PINTEREST_VIDEO_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.PINTEREST_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS = "3";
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
import { uploadVideoTool } from "../../src/mcp-server/tools/definitions/upload-video.tool.js";
import {
  AD,
  CAMP,
  CAMP_2,
  GROUP,
  lostReply,
  noContent,
  okAnswer,
  outcomeOf,
  pinError,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";
import type { WireRequest } from "../helpers/wire.js";

const CAMPAIGNS_PATH = `/v5/ad_accounts/${AD}/campaigns`;
const GROUPS_PATH = `/v5/ad_accounts/${AD}/ad_groups`;

/** The id a one-item batch write names (`[{ id, ...fields }]`). */
const itemId = (req: WireRequest): string | undefined =>
  Array.isArray(req.body) ? (req.body[0] as { id?: string })?.id : undefined;

/** The batch answer for one item. */
const itemAnswer = (entity: unknown) => new Response(JSON.stringify({ items: [{ data: entity }] }));

describe("every declared Pinterest write tool declares the version", () => {
  it.each([
    adjustBidsTool,
    bulkCreateEntitiesTool,
    bulkUpdateEntitiesTool,
    bulkUpdateStatusTool,
    createEntityTool,
    deleteEntityTool,
    duplicateEntityTool,
    submitReportTool,
    updateEntityTool,
    uploadVideoTool,
  ])("$name declares writeOutcomeVersion 1 and lists its evidence as untrusted", (tool) => {
    expect(
      (tool.annotations.cesteral as { writeOutcomeVersion?: number }).writeOutcomeVersion
    ).toBe(1);
    expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
    expect(Object.keys(tool.outputSchema.shape)).toContain("writeOutcome");
  });
});

describe("pinterest_delete_entity write outcome (#422)", () => {
  const h = useHarness();
  const archive = (ids: string[], extra: Record<string, unknown> = {}) =>
    h.call("pinterest_delete_entity", {
      entityType: "campaign",
      adAccountId: AD,
      entityIds: ids,
      ...extra,
    });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await archive([CAMP], { adAccountId: "someone-elses-account" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Pinterest write (SDK validation)", async () => {
    const result = await h.call("pinterest_delete_entity", {
      entityType: "campaign",
      adAccountId: AD,
    });

    expect(result.isError).toBe(true);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is applied when every id is archived, row by row", async () => {
    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) => itemAnswer({ id: itemId(req), status: "ARCHIVED" }),
    });

    const result = await archive([CAMP, CAMP_2]);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("is unknown at batch level for a mixed batch, with each row stating its own outcome", async () => {
    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) =>
        itemId(req) === CAMP ? itemAnswer({ id: CAMP, status: "ARCHIVED" }) : pinError(400, "No")(),
    });

    const result = await archive([CAMP, CAMP_2]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    const batch = outcomeOf(result);
    expect(batch.state).toBe("unknown");
    expect(batch.evidence).toBeUndefined();
  });

  it("marks a row unknown on a timeout, a lost reply, an exception on a 200 and an unreadable 200", async () => {
    for (const respond of [
      timeout,
      lostReply({ n: 0 }),
      okAnswer({ items: [{ exceptions: [{ code: 2, message: "gone" }] }] }),
      unreadableAnswer,
    ]) {
      h.route({ method: "PATCH", path: CAMPAIGNS_PATH, respond });

      const result = await archive([CAMP]);

      expect(result.structuredContent?.results[0].outcome).toBe("unknown");
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("deletes Pins on a 204, and marks a failed or unreadable row unknown", async () => {
    h.route({ method: "DELETE", path: "/v5/pins/900", respond: noContent });
    h.route({ method: "DELETE", path: "/v5/pins/901", respond: pinError(404, "No pin") });
    h.route({ method: "DELETE", path: "/v5/pins/902", respond: unreadableAnswer });

    const result = await h.call("pinterest_delete_entity", {
      entityType: "creative",
      adAccountId: AD,
      entityIds: ["900", "901", "902"],
    });

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");

    const ok = await h.call("pinterest_delete_entity", {
      entityType: "creative",
      adAccountId: AD,
      entityIds: ["900"],
    });
    expect(outcomeOf(ok)).toEqual({ version: 1, state: "applied" });
  });

  it("never re-sends an archive after a timeout", async () => {
    h.route({ method: "PATCH", path: CAMPAIGNS_PATH, respond: timeout });

    await archive([CAMP]);

    expect(h.writes()).toHaveLength(1);
  });

  it("states no outcome on a dry run", async () => {
    const result = await archive([CAMP], { dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_bulk_update_status write outcome (#422)", () => {
  const h = useHarness();
  const pause = (ids: string[], extra: Record<string, unknown> = {}) =>
    h.call("pinterest_bulk_update_status", {
      entityType: "campaign",
      adAccountId: AD,
      entityIds: ids,
      operationStatus: "PAUSED",
      ...extra,
    });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await pause([CAMP], { adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument (SDK validation)", async () => {
    const result = await h.call("pinterest_bulk_update_status", {
      entityType: "campaign",
      adAccountId: AD,
      entityIds: [CAMP],
    });

    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is applied when every row is confirmed", async () => {
    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) => itemAnswer({ id: itemId(req), status: "PAUSED" }),
    });

    const result = await pause([CAMP, CAMP_2]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("is unknown for a mixed batch: a 5xx row is re-sent and stays unknown", async () => {
    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) =>
        itemId(req) === CAMP ? itemAnswer({ id: CAMP, status: "PAUSED" }) : pinError(503, "Down")(),
    });

    const result = await pause([CAMP, CAMP_2]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
    // PATCH is re-sent after a 5xx (1 + 3 retries); the other row was sent once.
    expect(h.writes()).toHaveLength(5);
  });

  it("marks every row unknown when all of them time out", async () => {
    h.route({ method: "PATCH", path: CAMPAIGNS_PATH, respond: timeout });

    const result = await pause([CAMP, CAMP_2]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "unknown",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
    expect(h.writes()).toHaveLength(2);
  });
});

describe("pinterest_bulk_update_entities write outcome (#422)", () => {
  const h = useHarness();
  const update = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_bulk_update_entities", {
      entityType: "campaign",
      adAccountId: AD,
      items: [
        { entityId: CAMP, data: { name: "A" } },
        { entityId: CAMP_2, data: { name: "B" } },
      ],
      ...extra,
    });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await update({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is applied when every row is confirmed, and unknown for a mixed batch", async () => {
    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) => itemAnswer({ id: itemId(req) }),
    });
    expect(outcomeOf(await update())).toEqual({ version: 1, state: "applied" });

    h.route({
      method: "PATCH",
      path: CAMPAIGNS_PATH,
      respond: (req) => (itemId(req) === CAMP ? itemAnswer({ id: CAMP }) : pinError(400, "No")()),
    });
    const mixed = await update();
    expect(mixed.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(mixed).state).toBe("unknown");
  });

  it("is unknown for a lost reply and for an unreadable 200", async () => {
    for (const respond of [lostReply({ n: 0 }), unreadableAnswer]) {
      h.route({ method: "PATCH", path: CAMPAIGNS_PATH, respond });

      const result = await update();

      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
    }
  });

  it("states no outcome on a dry run", async () => {
    const result = await update({ dry_run: true });

    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_bulk_create_entities write outcome (#422)", () => {
  const h = useHarness();
  const data = { name: "Summer", objective_type: "AWARENESS" };
  const create = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_bulk_create_entities", {
      entityType: "campaign",
      adAccountId: AD,
      items: [data, { ...data, name: "Winter" }],
      ...extra,
    });

  it("refuses an empty item before any Pinterest write, with evidence", async () => {
    const result = await create({ items: [data, {}] });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await create({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is applied when every row is confirmed with its id", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: CAMPAIGNS_PATH,
      respond: () => itemAnswer({ id: `new-${++n}`, ...data }),
    });

    const result = await create();

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("is unknown for a mixed batch, and a row is never re-sent after a 5xx", async () => {
    let n = 0;
    h.route({
      method: "POST",
      path: CAMPAIGNS_PATH,
      respond: () => (++n === 1 ? itemAnswer({ id: "new-1" }) : pinError(503, "Down")()),
    });

    const result = await create();

    expect(h.writes()).toHaveLength(2);
    const outcomes = result.structuredContent?.results.map((r: any) => r.outcome);
    expect(outcomes).toEqual(["applied", "unknown"]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a row whose 200 holds an exception, no id, a lost reply or an unreadable body", async () => {
    for (const respond of [
      okAnswer({ items: [{ exceptions: [{ code: 3, message: "x" }] }] }),
      okAnswer({ items: [{ data: { name: "no id" } }] }),
      lostReply({ n: 0 }),
      unreadableAnswer,
      timeout,
    ]) {
      h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

      const result = await create();

      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("states no outcome on a dry run", async () => {
    const result = await create({ dry_run: true });

    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_adjust_bids write outcome (#422)", () => {
  const h = useHarness();
  const MISSING = "1700123456000";
  const adjust = (ids: string[], extra: Record<string, unknown> = {}) =>
    h.call("pinterest_adjust_bids", {
      adAccountId: AD,
      adjustments: ids.map((adGroupId) => ({ adGroupId, bidPrice: 2 })),
      ...extra,
    });

  it("refuses a mismatched account before any Pinterest request", async () => {
    const result = await adjust([GROUP], { adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument (SDK validation)", async () => {
    const result = await h.call("pinterest_adjust_bids", { adAccountId: AD });

    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is applied when the bid update is confirmed", async () => {
    h.route({ method: "PATCH", path: GROUPS_PATH, respond: () => itemAnswer({ id: GROUP }) });

    const result = await adjust([GROUP]);

    expect(result.structuredContent?.results[0]).toMatchObject({
      success: true,
      outcome: "applied",
    });
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
    expect(h.writes()[0]!.body).toEqual([{ bid_in_micro_currency: 2_000_000, id: GROUP }]);
  });

  it("marks a row whose read failed refused (nothing was sent) and the batch unknown", async () => {
    h.route({
      method: "GET",
      path: `${GROUPS_PATH}/${MISSING}`,
      respond: () => new Response("nope", { status: 404 }),
    });

    const result = await adjust([MISSING]);

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.results[0].outcome).toBe("refused");
    // A batch whose rows were all refused is unknown at batch level: evidence is per row.
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("marks a failed update unknown, in a batch with an applied row", async () => {
    h.route({
      method: "GET",
      path: `${GROUPS_PATH}/1700123456001`,
      response: { id: "1700123456001", bid_in_micro_currency: 1_000_000 },
    });
    h.route({
      method: "PATCH",
      path: GROUPS_PATH,
      respond: (req) => (itemId(req) === GROUP ? itemAnswer({ id: GROUP }) : timeout()),
    });

    const result = await adjust([GROUP, "1700123456001"]);

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "unknown",
    ]);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("marks a lost reply, a 4xx and an unconfirmed 200 unknown", async () => {
    for (const respond of [
      lostReply({ n: 0 }),
      pinError(400, "No"),
      okAnswer({ items: [{ exceptions: [{ code: 1 }] }] }),
      unreadableAnswer,
    ]) {
      h.route({ method: "PATCH", path: GROUPS_PATH, respond });

      const result = await adjust([GROUP]);

      expect(result.structuredContent?.results[0].outcome).toBe("unknown");
    }
  });

  it("states no outcome on a dry run", async () => {
    const result = await adjust([GROUP], { dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_submit_report write outcome (#422)", () => {
  const h = useHarness();
  const REPORTS = `/v5/ad_accounts/${AD}/reports`;
  const submit = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_submit_report", {
      adAccountId: AD,
      columns: ["IMPRESSION_1"],
      startDate: "2026-11-01",
      endDate: "2026-11-07",
      ...extra,
    });
  const postRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: REPORTS, respond });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await submit({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument (SDK validation)", async () => {
    const result = await h.call("pinterest_submit_report", { adAccountId: AD });

    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is unknown on a timeout and on a lost reply, and never re-sends the POST", async () => {
    for (const respond of [timeout, lostReply({ n: 0 })]) {
      postRoute(respond);

      const result = await submit();

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    }
    expect(h.writes()).toHaveLength(2);
  });

  it("is unknown for a 5xx (never re-sent), a 4xx and an unreadable 200", async () => {
    let answers = 0;
    postRoute(() => {
      answers++;
      return pinError(503, "Down")();
    });
    expect(outcomeOf(await submit()).state).toBe("unknown");
    expect(answers).toBe(1);

    for (const respond of [pinError(400, "Bad column"), unreadableAnswer]) {
      postRoute(respond);
      const outcome = outcomeOf(await submit());
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("is unknown when the 200 carries no report token", async () => {
    postRoute(okAnswer({}));

    const result = await submit();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied when Pinterest answers the report token, which is the operation id", async () => {
    postRoute(okAnswer({ token: "tok-123", report_status: "IN_PROGRESS" }));

    const result = await submit();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.taskId).toBe("tok-123");
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: "tok-123" });
  });

  it("states no outcome on a dry run", async () => {
    const result = await submit({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_upload_video write outcome (#422)", () => {
  const h = useHarness();
  const S3_HOST = "pinterest-media-upload.s3-accelerate.amazonaws.com";
  const UPLOAD_URL = `https://${S3_HOST}/`;
  const upload = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_upload_video", {
      adAccountId: AD,
      mediaUrl: "https://cdn.example.com/spot.mp4",
      ...extra,
    });
  const source = () =>
    h.stub.route({
      method: "GET",
      host: "cdn.example.com",
      path: "/spot.mp4",
      rawBody: Buffer.from("mp4-bytes", "latin1"),
      contentType: "video/mp4",
    });
  const register = (respond?: () => Response) =>
    h.route({
      method: "POST",
      path: "/v5/media",
      respond:
        respond ??
        okAnswer({
          media_id: "12345",
          media_type: "video",
          upload_url: UPLOAD_URL,
          upload_parameters: {},
        }),
    });
  const s3 = (respond: () => Response) =>
    h.stub.route({ method: "POST", host: S3_HOST, path: "/", respond });
  const status = (respond: () => Response) =>
    h.route({ method: "GET", path: "/v5/media/12345", respond });

  it("refuses a mismatched account before any request", async () => {
    const result = await upload({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument (SDK validation)", async () => {
    const result = await h.call("pinterest_upload_video", { adAccountId: AD });

    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is refused when the download fails: nothing was sent to Pinterest", async () => {
    h.stub.route({
      method: "GET",
      host: "cdn.example.com",
      path: "/spot.mp4",
      respond: () => new Response("gone", { status: 404 }),
    });

    const result = await upload();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is unknown when the register request times out or its reply is lost, and is never re-sent", async () => {
    source();
    for (const respond of [timeout, lostReply({ n: 0 })]) {
      register(respond);

      const result = await upload();

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    }
    expect(h.writes()).toHaveLength(2);
  });

  it("is unknown for a register 5xx (never re-sent), a 4xx and an unreadable 200", async () => {
    source();
    let answers = 0;
    register(() => {
      answers++;
      return pinError(503, "Down")();
    });
    expect(outcomeOf(await upload()).state).toBe("unknown");
    expect(answers).toBe(1);

    for (const respond of [pinError(400, "Bad"), unreadableAnswer]) {
      register(respond);
      expect(outcomeOf(await upload()).state).toBe("unknown");
    }
  });

  it("is unknown when the register answer lacks the media id or upload url", async () => {
    source();
    register(okAnswer({ media_type: "video" }));

    const result = await upload();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown once registered, when the file upload fails: the media may exist", async () => {
    source();
    register();
    s3(() => new Response("denied", { status: 403 }));

    const result = await upload();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when processing fails, and names the media", async () => {
    source();
    register();
    s3(okAnswer({}));
    status(okAnswer({ media_id: "12345", status: "failed" }));

    const result = await upload();

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.reason).toContain("12345");
    expect(outcome.operationId).toBe("12345");
  });

  it("is unknown, and returns the media id, when processing is not done within the poll window", async () => {
    source();
    register();
    s3(okAnswer({}));
    status(okAnswer({ media_id: "12345", status: "processing" }));

    const result = await upload();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.mediaId).toBe("12345");
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied when the media is registered, sent and processed", async () => {
    source();
    register();
    s3(okAnswer({}));
    status(okAnswer({ media_id: "12345", status: "succeeded" }));

    const result = await upload();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.mediaStatus).toBe("succeeded");
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: "12345" });
    expect(h.trail().filter((t) => t.startsWith("POST"))).toEqual(["POST /v5/media"]);
  });

  it("states no outcome on a dry run", async () => {
    const result = await upload({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});
