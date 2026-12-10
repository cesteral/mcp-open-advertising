// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * A TTD 429 is a refusal (#493), but only on the first request of a video
 * upload. Once TTD has issued the upload URL and the bytes are stored, a 429 on
 * the creative POST does not show the upload did not happen, so it stays
 * `unknown` (`markLaterUploadStep`).
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn(async () => new Response("", { status: 201 })) };
});

import { classifyUpstreamWriteError, JsonRpcErrorCode, McpError } from "@cesteral/shared";
import { TtdService } from "../../src/services/ttd/ttd-service.js";
import { ttdWriteOutcomeOptions } from "../../src/services/ttd/write-outcome.js";
import { createSpiedTtdRateLimiter } from "../helpers/spied-limiter.js";

const throttled = (path: string) =>
  new McpError(JsonRpcErrorCode.RateLimited, "TTD API error 429", {
    httpStatus: 429,
    url: `https://api.thetradedesk.com/v3${path}`,
    responseUrl: `https://api.thetradedesk.com/v3${path}`,
    errorBody: "Rate limit exceeded",
  });

const generated = {
  VideoUploadUrl: "https://upload.example-storage.net/videos/abc?sig=xyz",
  VideoContentType: "video/mp4",
  VideoUploadAttributes: { VideoCreativeId: "d41" },
};

function service(fetch: ReturnType<typeof vi.fn>) {
  return new TtdService(
    { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    createSpiedTtdRateLimiter(),
    { quotaClient: "c", fetch, fetchDirect: vi.fn() } as any
  );
}

const creative = {
  creativeName: "c",
  clickThroughUrl: "https://x.test",
  landingPageUrl: "https://x.test",
};

async function failure(fetch: ReturnType<typeof vi.fn>): Promise<unknown> {
  try {
    await service(fetch).uploadVideoCreative("adv1", "v.mp4", Buffer.from("v"), creative);
  } catch (error) {
    return error;
  }
  throw new Error("expected the upload to fail");
}

describe("ttd video upload: a 429 by step", () => {
  it("a 429 on the generate-URL POST (the first request) is refused", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(throttled("/creative/generateuploadurlforvideocreative"));
    const outcome = classifyUpstreamWriteError(await failure(fetch), ttdWriteOutcomeOptions);
    expect(outcome.state).toBe("refused");
  });

  it("a 429 on the creative POST, after the bytes were stored, is unknown", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(generated)
      .mockRejectedValueOnce(throttled("/creative"));
    const error = await failure(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    const outcome = classifyUpstreamWriteError(error, ttdWriteOutcomeOptions);
    expect(outcome.state).toBe("unknown");
  });
});
