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

import { SnapchatHttpClient } from "../../src/services/snapchat/snapchat-http-client.js";
import { SnapchatService } from "../../src/services/snapchat/snapchat-service.js";

describe("Snapchat POST reads are re-sent after a 429 (readOnly)", () => {
  const client = () =>
    new SnapchatHttpClient(
      { getAccessToken: async () => "t", validate: async () => undefined } as never,
      "https://adsapi.snapchat.com",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends the audience_size_v2 POST after a 429", async () => {
    const service = new SnapchatService(client(), "org1", "acct1", new RateLimiter());
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { request_status: "SUCCESS" }));

    await service.getAudienceEstimate({ targeting: {} });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send a create POST after the same 429", async () => {
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(
      client().post("/v1/adaccounts/acct1/campaigns", { campaigns: [] })
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
