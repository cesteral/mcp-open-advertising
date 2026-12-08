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

import { TikTokHttpClient } from "../../src/services/tiktok/tiktok-http-client.js";
import { TikTokService } from "../../src/services/tiktok/tiktok-service.js";

describe("TikTok POST reads are re-sent after a 429 (readOnly)", () => {
  const client = () =>
    new TikTokHttpClient(
      { getAccessToken: async () => "t", validate: async () => undefined } as never,
      "adv1",
      "https://business-api.tiktok.com",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends the targeting search POST after a 429", async () => {
    const service = new TikTokService(new RateLimiter(), client(), logger);
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { code: 0, message: "OK", data: { list: [] } }));

    await service.searchTargeting({ placements: [] });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send a create POST after the same 429", async () => {
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(client().post("/open_api/v1.3/campaign/create/", {})).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
