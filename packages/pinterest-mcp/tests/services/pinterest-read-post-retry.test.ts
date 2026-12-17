import { describe, it, expect, vi, beforeEach } from "vitest";
import pino from "pino";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, RateLimiter } from "@cesteral/shared";
const mockFetch = vi.mocked(fetchWithTimeout);
const answer = (status: number, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Retry-After": "0" },
  });
const logger = pino({ level: "silent" });

import { PinterestHttpClient } from "../../src/services/pinterest/pinterest-http-client.js";
import { PinterestService } from "../../src/services/pinterest/pinterest-service.js";

describe("Pinterest POST reads are re-sent after a 429 (readOnly)", () => {
  const client = () =>
    new PinterestHttpClient(
      {
        getAccessToken: async () => "t",
        validate: async () => undefined,
        userId: "u",
        adAccountId: "123",
      } as never,
      "123",
      "https://api.pinterest.com/v5",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends the audience sizing POST after a 429", async () => {
    const service = new PinterestService(new RateLimiter(), client(), logger);
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { audience_size_lower_bound: 1 }));

    await service.getAudienceEstimate({ adAccountId: "123" }, { GENDER: ["female"] });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send the ad preview POST after a 429 (ads_write, #493)", async () => {
    const service = new PinterestService(new RateLimiter(), client(), logger);
    mockFetch
      .mockResolvedValueOnce(answer(200, { id: "1600", pin_id: "7389" }))
      .mockResolvedValue(answer(429, "slow down"));

    await expect(service.getAdPreviews({ adAccountId: "123" }, "1600")).rejects.toThrow();
    // The ad read, then one preview POST: not re-sent.
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send a create POST after the same 429", async () => {
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(client().post("/v5/ad_accounts/123/campaigns", [{}])).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
