import { describe, it, expect, vi, beforeEach } from "vitest";
import pino from "pino";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, RateLimiter } from "@cesteral/shared";
import { SA360HttpClient } from "../../src/services/sa360/sa360-http-client.js";
import { SA360Service } from "../../src/services/sa360/sa360-service.js";

const mockFetch = vi.mocked(fetchWithTimeout);
const answer = (status: number, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Retry-After": "0" },
  });

describe("SA360 POST reads are re-sent after a 429 (readOnly)", () => {
  const logger = pino({ level: "silent" });
  const client = () =>
    new SA360HttpClient(
      { getAccessToken: async () => "t", loginCustomerId: undefined } as never,
      "https://searchads360.googleapis.com/v0",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends searchAds360:search after a 429", async () => {
    const service = new SA360Service(logger, new RateLimiter(), client());
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { results: [{}] }));

    const result = await service.sa360Search("123", "SELECT campaign.id FROM campaign");

    expect(result.results).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("re-sends searchAds360Fields:search after a 429", async () => {
    const service = new SA360Service(logger, new RateLimiter(), client());
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { results: [{}] }));

    const result = await service.searchFields("SELECT name WHERE name = 'x'");

    expect(result.fields).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
