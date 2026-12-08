import { describe, it, expect, vi, beforeEach } from "vitest";
import pino from "pino";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, RateLimiter } from "@cesteral/shared";
import { TtdHttpClient } from "../../src/services/ttd/ttd-http-client.js";
import { TtdService } from "../../src/services/ttd/ttd-service.js";
import { TtdReportingService } from "../../src/services/ttd/ttd-reporting-service.js";
import { isReadOnlyGraphqlDocument } from "../../src/mcp-server/tools/utils/graphql-document.js";

const mockFetch = vi.mocked(fetchWithTimeout);
const answer = (status: number, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Retry-After": "0" },
  });

describe("TTD POST reads are re-sent after a 429 (readOnly)", () => {
  const logger = pino({ level: "silent" });
  const client = () =>
    new TtdHttpClient(
      { getAccessToken: async () => "t", quotaClient: "q" } as never,
      "https://api.thetradedesk.com/v3",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends an entity query (POST /campaign/query/advertiser) after a 429", async () => {
    const service = new TtdService(logger, new RateLimiter(), client());
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { Result: [{ CampaignId: "c1" }] }));

    const result = await service.listEntities("campaign", { advertiserId: "adv1" });

    expect(result.entities).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("re-sends a GraphQL query after a 429", async () => {
    const service = new TtdService(logger, new RateLimiter(), client());
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { data: { x: 1 } }));

    await service.graphqlQuery("query { me { id } }");

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does NOT re-send a GraphQL mutation after the same 429", async () => {
    const service = new TtdService(logger, new RateLimiter(), client());
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(
      service.graphqlQuery("mutation Del($id: ID!) { bidListDelete(input: {id: $id}) { id } }")
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does NOT re-send a bulk job submission after a 429", async () => {
    const service = new TtdService(logger, new RateLimiter(), client());
    mockFetch.mockResolvedValue(answer(429, "slow down"));

    await expect(
      service.graphqlQuery("query { createQueryBulk(input: {}) { data { id } } }")
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("re-sends a report execution query (poll) after a 429", async () => {
    const reporting = new TtdReportingService(new RateLimiter(), client(), logger);
    mockFetch
      .mockResolvedValueOnce(answer(429, "slow down"))
      .mockResolvedValueOnce(answer(200, { Result: [], ResultCount: 0, TotalFilteredCount: 0 }));

    await reporting.listReportSchedules({ PageSize: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("classifies documents conservatively", () => {
    expect(isReadOnlyGraphqlDocument("query { a }")).toBe(true);
    expect(isReadOnlyGraphqlDocument('query { a(name: "mutation") }')).toBe(true);
    expect(isReadOnlyGraphqlDocument("mutation M { a }")).toBe(false);
    expect(isReadOnlyGraphqlDocument("query { createMutationBulk(input: {}) { id } }")).toBe(false);
  });
});
