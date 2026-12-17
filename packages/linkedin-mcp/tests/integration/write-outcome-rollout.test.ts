// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The LinkedIn bulk tools, `linkedin_adjust_bids` and the two uploads state what
 * their write did (#422, #444), each with its own cases: per-row outcomes and a
 * batch outcome for the bulk tools, and a multi-step flow for the uploads whose
 * later steps can never show the upload did not happen. See
 * write-outcome-harness.ts for the transport; the single-entity writes are in
 * write-outcome.test.ts.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.LINKEDIN_RATE_LIMIT_PER_MINUTE = "1000";
});

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import {
  ACCOUNT,
  API_HOST,
  created,
  linkedinError,
  lostReply,
  noContent,
  okJson,
  outcomeOf,
  plainAnswer,
  quotaExceeded,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const BULK_AND_UPLOAD_TOOLS = [
  "linkedin_adjust_bids",
  "linkedin_bulk_create_entities",
  "linkedin_bulk_update_entities",
  "linkedin_bulk_update_status",
  "linkedin_upload_image",
  "linkedin_upload_video",
];

describe("every LinkedIn bulk and upload write declares the write outcome version", () => {
  it.each(BULK_AND_UPLOAD_TOOLS)("%s", (name) => {
    const tool = allTools.find((t) => t.name === name) as any;
    expect(tool, name).toBeDefined();
    expect(tool.annotations.cesteral.writeOutcomeVersion).toBe(1);
    expect(tool.outputSchema.shape.writeOutcome).toBeDefined();
    expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
  });
});

// ─── The bulk tools ──────────────────────────────────────────────────

const C1 = "urn:li:sponsoredCampaign:111";
const C2 = "urn:li:sponsoredCampaign:222";
const PATH1 = "/rest/adAccounts/512345678/adCampaigns/111";
const PATH2 = "/rest/adAccounts/512345678/adCampaigns/222";
const CREATE_PATH = "/rest/adAccounts/512345678/adCampaignGroups";

interface BulkWrite {
  tool: string;
  args: Record<string, unknown>;
  /** The argument whose absence the SDK refuses. */
  required: string;
  /** Route one row's request: `n` is the row's position. */
  route: (h: ReturnType<typeof useHarness>, answers: Array<() => Response>) => void;
  /** An answer that confirms a row. */
  confirmed: (n: number) => () => Response;
  /** A 2xx that does not confirm a row (undefined: the tool treats every 2xx as confirmed). */
  unconfirmed?: () => Response;
  rows: (result: { structuredContent?: Record<string, any> }) => Array<{ outcome: string }>;
}

const updateRoute: BulkWrite["route"] = (h, answers) => {
  h.route({ method: "POST", path: PATH1, respond: answers[0] });
  h.route({ method: "POST", path: PATH2, respond: answers[1] });
};

const BULK_WRITES: BulkWrite[] = [
  {
    tool: "linkedin_bulk_update_status",
    args: { entityType: "campaign", entityUrns: [C1, C2], adAccountUrn: ACCOUNT, status: "PAUSED" },
    required: "status",
    route: updateRoute,
    confirmed: () => noContent,
    rows: (r) => r.structuredContent?.results,
  },
  {
    tool: "linkedin_bulk_update_entities",
    args: {
      entityType: "campaign",
      adAccountUrn: ACCOUNT,
      items: [
        { entityUrn: C1, data: { name: "a" } },
        { entityUrn: C2, data: { name: "b" } },
      ],
    },
    required: "items",
    route: updateRoute,
    confirmed: () => noContent,
    rows: (r) => r.structuredContent?.results,
  },
  {
    tool: "linkedin_adjust_bids",
    args: {
      adAccountUrn: ACCOUNT,
      adjustments: [
        { campaignUrn: C1, amount: "10.00", currencyCode: "USD" },
        { campaignUrn: C2, amount: "12.00", currencyCode: "USD" },
      ],
    },
    required: "adjustments",
    route: updateRoute,
    confirmed: () => noContent,
    rows: (r) => r.structuredContent?.results,
  },
  {
    tool: "linkedin_bulk_create_entities",
    args: {
      entityType: "campaignGroup",
      adAccountUrn: ACCOUNT,
      items: [
        { name: "a", account: ACCOUNT, status: "DRAFT" },
        { name: "b", account: ACCOUNT, status: "DRAFT" },
      ],
    },
    required: "items",
    // Items go out concurrently to one path (and a throttled one is re-sent), so a
    // request takes the answer of the item it carries.
    route: (h, answers) => {
      h.route({
        method: "POST",
        path: CREATE_PATH,
        respond: (req) => answers[(req.body as { name: string }).name === "a" ? 0 : 1]!(),
      });
    },
    confirmed: (n) => created(`90${n}`),
    unconfirmed: () => new Response("", { status: 201 }),
    rows: (r) => r.structuredContent?.results,
  },
];

describe.each(BULK_WRITES)("$tool write outcome (#444)", (w) => {
  const h = useHarness();
  const run = (extra: Record<string, unknown> = {}) => h.call(w.tool, { ...w.args, ...extra });

  it("refuses a missing required argument before any LinkedIn write (SDK validation)", async () => {
    const { [w.required]: _omitted, ...rest } = w.args;
    const result = await h.call(w.tool, rest);

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("states applied on every row and the batch when LinkedIn confirms each write", async () => {
    w.route(h, [w.confirmed(0), w.confirmed(1)]);

    const result = await run();

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(2);
    expect(w.rows(result).map((r) => r.outcome)).toEqual(["applied", "applied"]);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown at batch level for a mixed batch, with each row stating its own outcome", async () => {
    w.route(h, [w.confirmed(0), () => quotaExceeded()]);

    const result = await run();

    const rows = w.rows(result).map((r) => r.outcome);
    expect([...rows].sort()).toEqual(["applied", "unknown"]);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.reason).toContain("1 of 2 rows did not apply");
  });

  it("marks a timed-out row unknown and never claims the batch was refused", async () => {
    w.route(h, [w.confirmed(0), () => timeout()]);

    const result = await run();

    expect(w.rows(result).map((r) => r.outcome)).toContain("unknown");
    expect(outcomeOf(result).state).toBe("unknown");
    expect(outcomeOf(result).evidence).toBeUndefined();
  });

  it("marks a row whose reply was lost unknown", async () => {
    const applied = { n: 0 };
    w.route(h, [w.confirmed(0), () => lostReply(applied)()]);

    const result = await run();

    expect(applied.n).toBe(1);
    expect(w.rows(result).map((r) => r.outcome)).toContain("unknown");
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("marks a row unknown for a 5xx, a non-platform 4xx and an unreadable 200", async () => {
    for (const bad of [
      () => linkedinError(503, "SERVICE_UNAVAILABLE")(),
      () => plainAnswer(400, "Bad Request")(),
      () => linkedinError(400, "INVALID_VALUE")(),
      () => unreadableAnswer(),
    ]) {
      w.route(h, [w.confirmed(0), bad]);

      const result = await run();

      expect(w.rows(result).map((r) => r.outcome)).toContain("unknown");
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("is unknown at batch level, and on every row, when every row met a 429 QUOTA_EXCEEDED", async () => {
    w.route(h, [() => quotaExceeded(), () => quotaExceeded()]);

    const result = await run();

    expect(w.rows(result).map((r) => r.outcome)).toEqual(
      // adjust_bids stops at a throttle and sends nothing for the rest.
      w.tool === "linkedin_adjust_bids" ? ["unknown", "refused"] : ["unknown", "unknown"]
    );
    expect(outcomeOf(result).state).toBe("unknown");
  });

  if (w.unconfirmed) {
    it("marks a row unknown when LinkedIn answers 2xx without naming what it created", async () => {
      w.route(h, [w.confirmed(0), w.unconfirmed!]);

      const result = await run();

      expect(
        w
          .rows(result)
          .map((r) => r.outcome)
          .sort()
      ).toEqual(["applied", "unknown"]);
      expect(outcomeOf(result).state).toBe("unknown");
    });
  }

  it("returns no outcome on a dry run", async () => {
    const result = await run({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("linkedin_adjust_bids stops at a rate limit and states what it did not send", () => {
  const h = useHarness();

  it("states the throttled row unknown and the skipped rows refused: nothing was sent for them", async () => {
    updateRoute(h, [() => quotaExceeded(), () => noContent()]);
    // Sequential: the first row's throttle ends the batch.
    const result = await h.call("linkedin_adjust_bids", {
      adAccountUrn: ACCOUNT,
      adjustments: [
        { campaignUrn: C1, amount: "10.00", currencyCode: "USD" },
        { campaignUrn: C2, amount: "12.00", currencyCode: "USD" },
      ],
    });

    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "unknown",
      "refused",
    ]);
    expect(h.writes().every((r) => r.path === PATH1)).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });
});

// ─── The uploads ─────────────────────────────────────────────────────

const MEDIA_HOST = "cdn.example.com";
const UPLOAD_HOST = "www.linkedin.com";
const OWNER = "urn:li:organization:5583111";
const IMAGE_URN = "urn:li:image:C4E10AQFoyyAjHPMQuQ";
const VIDEO_URN = "urn:li:video:C5505AQH-oV1qvnFtKA";
const IMAGE_PUT = `https://${UPLOAD_HOST}/dms-uploads/img/uploaded-image/0`;
const VIDEO_PUT = `https://${UPLOAD_HOST}/dms-uploads/vid/uploadedVideo`;
const BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

interface Upload {
  tool: string;
  mediaPath: string;
  contentType: string;
  /** LinkedIn's initialize answer. */
  initAnswer: unknown;
  put: string;
  initPath: string;
  /** Requests after the first that create or finalize the upload. */
  finalize?: { path: string };
}

const UPLOADS: Upload[] = [
  {
    tool: "linkedin_upload_image",
    mediaPath: "/banner.png",
    contentType: "image/png",
    initAnswer: { value: { uploadUrl: IMAGE_PUT, image: IMAGE_URN } },
    put: IMAGE_PUT,
    initPath: "/rest/images",
  },
  {
    tool: "linkedin_upload_video",
    mediaPath: "/spot.mp4",
    contentType: "video/mp4",
    initAnswer: {
      value: {
        video: VIDEO_URN,
        uploadToken: "tok",
        uploadInstructions: [{ uploadUrl: VIDEO_PUT, firstByte: 0, lastByte: BYTES.length - 1 }],
      },
    },
    put: VIDEO_PUT,
    initPath: "/rest/videos",
    finalize: { path: "/rest/videos" },
  },
];

describe.each(UPLOADS)("$tool write outcome (#444)", (u) => {
  const h = useHarness();
  const args = { ownerUrn: OWNER, mediaUrl: `https://${MEDIA_HOST}${u.mediaPath}` };
  const run = (extra: Record<string, unknown> = {}) => h.call(u.tool, { ...args, ...extra });
  const action = (name: string) => (req: { rawQuery: string }) => req.rawQuery === `action=${name}`;
  const apiWrites = () => h.stub.requests.filter((r) => r.method !== "GET");

  const media = () =>
    h.stub.route({
      method: "GET",
      host: MEDIA_HOST,
      path: u.mediaPath,
      rawBody: BYTES,
      contentType: u.contentType,
    });
  const init = (respond: () => Response) => {
    media();
    h.route({
      method: "POST",
      path: u.initPath,
      match: action("initializeUpload"),
      respond,
    });
  };
  const put = (respond: () => Response) =>
    h.stub.route({ method: "PUT", host: UPLOAD_HOST, path: new URL(u.put).pathname, respond });
  const finalize = (respond: () => Response) =>
    h.route({ method: "POST", path: u.initPath, match: action("finalizeUpload"), respond });
  const putOk = () => new Response("", { status: 201, headers: { etag: '"etag-1"' } });

  /** The steps after the initialize that the flow needs to complete. */
  const restOk = () => {
    put(putOk);
    if (u.finalize) finalize(noContent);
  };

  it("refuses a missing required argument before any request (SDK validation)", async () => {
    const result = await h.call(u.tool, { mediaUrl: args.mediaUrl });

    expect(result.isError).toBe(true);
    expect(apiWrites()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is refused before any LinkedIn request when the media cannot be fetched", async () => {
    h.stub.route({
      method: "GET",
      host: MEDIA_HOST,
      path: u.mediaPath,
      status: 404,
      rawBody: "gone",
    });

    const result = await run();

    expect(result.isError).toBe(true);
    expect(
      h.stub
        .to(API_HOST)
        .filter((r) => r.path.startsWith("/rest/images") || r.path.startsWith("/rest/videos"))
    ).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown when the initialize request times out, and is not re-sent", async () => {
    init(() => timeout());

    const result = await run();

    expect(apiWrites()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when LinkedIn applies the initialize and the reply is lost", async () => {
    const applied = { n: 0 };
    init(() => lostReply(applied)());

    const result = await run();

    expect(applied.n).toBe(1);
    expect(apiWrites()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for an initialize 5xx, a non-platform 4xx, an unrecognized 4xx and an unreadable 200", async () => {
    for (const bad of [
      () => linkedinError(503, "SERVICE_UNAVAILABLE")(),
      () => plainAnswer(400, "Bad Request")(),
      () => linkedinError(400, "INVALID_VALUE")(),
      () => unreadableAnswer(),
    ]) {
      init(bad);

      const result = await run();

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("is unknown on a 429 QUOTA_EXCEEDED at initialize: the definitive set is empty", async () => {
    init(() => quotaExceeded());

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.stub.requests.some((r) => r.method === "PUT")).toBe(false);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when the initialize answers 2xx without the media it should name", async () => {
    init(okJson({ value: {} }));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the initialize applied and the byte upload then fails", async () => {
    for (const bad of [
      () => new Response("boom", { status: 500 }),
      () => new Response("slow down", { status: 429 }),
      () => timeout(),
      () => lostReply({ n: 0 })(),
    ]) {
      init(okJson(u.initAnswer));
      put(bad);
      if (u.finalize) finalize(noContent);

      const result = await run();

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("is applied when every step of the upload is confirmed", async () => {
    init(okJson(u.initAnswer));
    restOk();

    const result = await run();

    expect(result.isError).toBeFalsy();
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("applied");
    expect(outcome.version).toBe(1);
  });

  it("returns no outcome on a dry run", async () => {
    const result = await run({ dry_run: true });

    expect(h.stub.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    expect(h.stub.requests.some((r) => r.host === MEDIA_HOST)).toBe(false);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("linkedin_upload_video finalize, after the initialize and the parts have left", () => {
  const h = useHarness();
  const video = UPLOADS[1]!;
  const args = { ownerUrn: OWNER, mediaUrl: `https://${MEDIA_HOST}${video.mediaPath}` };

  function flow(finalizeAnswer: () => Response) {
    h.stub.route({
      method: "GET",
      host: MEDIA_HOST,
      path: video.mediaPath,
      rawBody: BYTES,
      contentType: video.contentType,
    });
    h.route({
      method: "POST",
      path: "/rest/videos",
      match: (r) => r.rawQuery === "action=initializeUpload",
      respond: okJson(video.initAnswer),
    });
    h.stub.route({
      method: "PUT",
      host: UPLOAD_HOST,
      path: new URL(VIDEO_PUT).pathname,
      respond: () => new Response("", { status: 201, headers: { etag: '"etag-1"' } }),
    });
    h.route({
      method: "POST",
      path: "/rest/videos",
      match: (r) => r.rawQuery === "action=finalizeUpload",
      respond: finalizeAnswer,
    });
  }

  it("is unknown for a QUOTA_EXCEEDED, because the video already exists upstream", async () => {
    flow(() => quotaExceeded());

    const result = await h.call("linkedin_upload_video", args);

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown for a timeout, a 5xx and an unreadable 200", async () => {
    for (const bad of [
      () => timeout(),
      () => linkedinError(503, "SERVICE_UNAVAILABLE")(),
      () => unreadableAnswer(),
    ]) {
      flow(bad);

      const result = await h.call("linkedin_upload_video", args);

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    }
  });

  it("sends the parts and the finalize in order, then states applied", async () => {
    flow(() => noContent());

    const result = await h.call("linkedin_upload_video", args);

    expect(outcomeOf(result).state).toBe("applied");
    expect(
      h.stub.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.rawQuery}`)
    ).toEqual(["POST action=initializeUpload", "PUT ", "POST action=finalizeUpload"]);
  });
});
