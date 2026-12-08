import { describe, it, expect, vi, beforeEach } from "vitest";
import pino from "pino";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout } from "@cesteral/shared";
import { GAdsHttpClient } from "../../src/services/gads/gads-http-client.js";
import { GAdsService } from "../../src/services/gads/gads-service.js";
import { createSpiedRateLimiter } from "../helpers/spied-rate-limiter.js";

const mockFetch = vi.mocked(fetchWithTimeout);
const answer = (status: number, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Retry-After": "0" },
  });

describe("Google Ads POST reads are re-sent after a 429 (readOnly)", () => {
  beforeEach(() => mockFetch.mockReset());

  it("re-sends a GAQL search (POST googleAds:search) after a 429", async () => {
    const logger = pino({ level: "silent" });
    const client = new GAdsHttpClient(
      { getAccessToken: async () => "t", developerToken: "d", loginCustomerId: undefined } as never,
      "https://googleads.googleapis.com/v26",
      logger
    );
    const service = new GAdsService(logger, createSpiedRateLimiter(), client);
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { results: [{ campaign: { id: "1" } }] }));

    const result = await service.gaqlSearch("1234567890", "SELECT campaign.id FROM campaign");

    expect(result.results).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send a mutate (a write) after the same 429", async () => {
    const logger = pino({ level: "silent" });
    const client = new GAdsHttpClient(
      { getAccessToken: async () => "t", developerToken: "d", loginCustomerId: undefined } as never,
      "https://googleads.googleapis.com/v26",
      logger
    );
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(
      client.fetch("/customers/1/campaigns:mutate", undefined, { method: "POST", body: "{}" })
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
