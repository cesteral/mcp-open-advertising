import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPlatformRateLimiter, type RateLimiter } from "@cesteral/shared";
import { MetaTargetingService } from "../../src/services/meta/meta-targeting-service.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

function createMockHttpClient() {
  return {
    quotaUser: "u-1",
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  } as any;
}

// Real limiter (same factory the server uses), spied so call assertions keep
// working; capacity is high so these tests exercise service logic (#236).
const limiters: RateLimiter[] = [];
function createMockRateLimiter(): RateLimiter {
  const limiter = createPlatformRateLimiter("meta", 1000);
  limiters.push(limiter);
  vi.spyOn(limiter, "consume");
  return limiter;
}

afterEach(() => {
  for (const l of limiters.splice(0)) l.destroy();
});

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as any;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MetaTargetingService", () => {
  let service: MetaTargetingService;
  let httpClient: ReturnType<typeof createMockHttpClient>;
  let rateLimiter: ReturnType<typeof createMockRateLimiter>;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    httpClient = createMockHttpClient();
    rateLimiter = createMockRateLimiter();
    logger = createMockLogger();
    service = new MetaTargetingService(rateLimiter, httpClient, logger);
  });

  // ==========================================================================
  // searchTargeting
  // ==========================================================================

  describe("searchTargeting", () => {
    it("calls httpClient.get with /search path", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga");

      expect(httpClient.get).toHaveBeenCalledTimes(1);
      const [path] = httpClient.get.mock.calls[0];
      expect(path).toBe("/search");
    });

    it("passes type and query as params", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params.type).toBe("adinterest");
      expect(params.q).toBe("yoga");
    });

    it("passes limit as string when provided", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga", 25);

      const [, params] = httpClient.get.mock.calls[0];
      expect(params.limit).toBe("25");
    });

    it("does not include limit when not provided", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params.limit).toBeUndefined();
    });

    it("returns the response from httpClient", async () => {
      const targetingResults = {
        data: [{ id: "6003139266461", name: "Yoga", audience_size_lower_bound: 1000000 }],
      };
      httpClient.get.mockResolvedValueOnce(targetingResults);

      const result = await service.searchTargeting("adinterest", "yoga");

      expect(result).toEqual(targetingResults);
    });

    it("draws on the session user's bucket", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga");

      expect(rateLimiter.consume).toHaveBeenCalledWith("meta:user:u-1", 1);
    });

    it("works with different targeting types", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adgeolocation", "New York");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params.type).toBe("adgeolocation");
      expect(params.q).toBe("New York");
    });

    it.each([
      ["adinterestsuggestion", "Golf, Tennis", "interest_list", '["Golf","Tennis"]'],
      ["adinterestvalid", "Golf", "interest_list", '["Golf"]'],
      ["adinterestvalid", "6003510075864", "interest_fbid_list", '["6003510075864"]'],
    ])("sends %s %s as a JSON array in %s", async (type, query, key, value) => {
      await service.searchTargeting(type, query);

      const params = httpClient.get.mock.calls[0]![1];
      expect(params).toEqual({ type, [key]: value });
    });

    it("omits `class` when not provided", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.searchTargeting("adinterest", "yoga");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params).not.toHaveProperty("class");
    });
  });

  // ==========================================================================
  // getTargetingOptions
  // ==========================================================================

  describe("getTargetingOptions", () => {
    it("calls httpClient.get with correct path", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123");

      expect(httpClient.get).toHaveBeenCalledTimes(1);
      const [path] = httpClient.get.mock.calls[0];
      expect(path).toBe("/act_123/targetingbrowse");
    });

    it("normalizes account ID with act_ prefix", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("123456");

      const [path] = httpClient.get.mock.calls[0];
      expect(path).toBe("/act_123456/targetingbrowse");
    });

    it("keeps act_ prefix when already present", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123456");

      const [path] = httpClient.get.mock.calls[0];
      expect(path).toBe("/act_123456/targetingbrowse");
    });

    // basis: facebook-business-sdk-codegen api_specs/specs/AdAccount.json,
    // GET targetingbrowse — the filter param is `limit_type` (enum
    // adaccounttargetingbrowse_limit_type_enum_param); there is no `type`.
    it("sends the type filter as limit_type", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123", "interests");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params).toEqual({ limit_type: "interests" });
    });

    it("lowercases the filter to match the limit_type enum", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123", "Behaviors");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params.limit_type).toBe("behaviors");
    });

    it("does not include a filter when not provided", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123");

      const [, params] = httpClient.get.mock.calls[0];
      expect(params).toEqual({});
    });

    it("returns the response from httpClient", async () => {
      const browseResults = {
        data: [{ id: "6003139266461", name: "Sports", type: "interests" }],
      };
      httpClient.get.mockResolvedValueOnce(browseResults);

      const result = await service.getTargetingOptions("act_123", "interests");

      expect(result).toEqual(browseResults);
    });

    it("draws on the named ad account's bucket", async () => {
      httpClient.get.mockResolvedValueOnce({ data: [] });

      await service.getTargetingOptions("act_123");

      expect(rateLimiter.consume).toHaveBeenCalledWith("meta:user:u-1:account:act_123", 1);
    });
  });
});
