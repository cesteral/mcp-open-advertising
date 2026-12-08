// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `pinterest_upload_video` under the caller's time budget (`cesteral/timeBudgetMs`,
 * governance-layer#3689): the processing poll stops at the deadline and the upload
 * answers `unknown` with the media id as its operation id, which is what it
 * already answers when the poll window runs out. Through the real transport, with
 * only `fetch` replaced.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.PINTEREST_RATE_LIMIT_PER_MINUTE = "1000";
  process.env.PINTEREST_VIDEO_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.PINTEREST_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS = "50";
});

import { TIME_BUDGET_META_KEY } from "@cesteral/shared";
import { AD, okAnswer, outcomeOf, useHarness } from "../helpers/write-outcome-harness.js";

describe("pinterest_upload_video under a time budget", () => {
  const h = useHarness();
  const S3_HOST = "pinterest-media-upload.s3-accelerate.amazonaws.com";

  const arrange = () => {
    h.stub.route({
      method: "GET",
      host: "cdn.example.com",
      path: "/spot.mp4",
      rawBody: Buffer.from("mp4-bytes", "latin1"),
      contentType: "video/mp4",
    });
    h.route({
      method: "POST",
      path: "/v5/media",
      respond: okAnswer({
        media_id: "12345",
        media_type: "video",
        upload_url: `https://${S3_HOST}/`,
        upload_parameters: {},
      }),
    });
    h.stub.route({ method: "POST", host: S3_HOST, path: "/", respond: okAnswer({}) });
    h.route({
      method: "GET",
      path: "/v5/media/12345",
      respond: okAnswer({ media_id: "12345", status: "processing" }),
    });
  };
  const upload = (budgetMs?: unknown) =>
    h.call(
      "pinterest_upload_video",
      { adAccountId: AD, mediaUrl: "https://cdn.example.com/spot.mp4" },
      budgetMs === undefined ? undefined : { [TIME_BUDGET_META_KEY]: budgetMs }
    );
  const statusReads = () => h.trail().filter((t) => t === "GET /v5/media/12345");

  it("stops polling at the deadline and answers unknown with the media id", async () => {
    arrange();

    const result = await upload(3_000);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.mediaId).toBe("12345");
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe("12345");
    // The upload itself was sent; only the poll was cut short.
    expect(h.writes().map((r) => r.path)).toEqual(["/v5/media"]);
    expect(h.stub.to(S3_HOST)).toHaveLength(1);
    expect(statusReads()).toHaveLength(0);
  });

  it("polls to the end of its own window when there is no budget", async () => {
    arrange();

    const result = await upload();

    expect(outcomeOf(result).state).toBe("unknown");
    expect(statusReads().length).toBe(50);
  });
});
