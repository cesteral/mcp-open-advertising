import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock fetchWithTimeout from shared
vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, JsonRpcErrorCode } from "@cesteral/shared";
const mockFetchWithTimeout = vi.mocked(fetchWithTimeout);

import { MetaGraphApiClient } from "../../src/services/meta/meta-graph-api-client.js";
import type { MetaAuthAdapter } from "../../src/auth/meta-auth-adapter.js";

const mockAuthAdapter: MetaAuthAdapter = {
  getAccessToken: vi.fn().mockResolvedValue("test-access-token"),
  userId: "test-user",
};

const mockLogger: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

describe("MetaGraphApiClient", () => {
  let client: MetaGraphApiClient;

  beforeEach(() => {
    client = new MetaGraphApiClient(mockAuthAdapter, "https://graph.test/v21.0", mockLogger);
    mockFetchWithTimeout.mockReset();
    vi.mocked(mockAuthAdapter.getAccessToken).mockResolvedValue("test-access-token");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockOkResponse(body: unknown = { data: "ok" }) {
    mockFetchWithTimeout.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => body,
      headers: new Headers(),
    } as unknown as Response);
  }

  function mockErrorResponse(
    status: number,
    metaError?: { error: { message: string; type: string; code: number } }
  ) {
    mockFetchWithTimeout.mockResolvedValueOnce({
      ok: false,
      status,
      text: async () => (metaError ? JSON.stringify(metaError) : "error"),
      headers: new Headers(),
    } as unknown as Response);
  }

  describe("GET requests", () => {
    it("makes correct GET request with Bearer auth header", async () => {
      mockOkResponse({ id: "123" });

      const result = await client.get("/me", { fields: "id,name" });
      expect(result).toEqual({ id: "123" });

      const [calledUrl, , , options] = mockFetchWithTimeout.mock.calls[0];
      expect(calledUrl).toContain("/me");
      expect(calledUrl).toContain("fields=id%2Cname");
      expect(calledUrl).not.toContain("access_token=");
      expect((options?.headers as Record<string, string>)["Authorization"]).toBe(
        "Bearer test-access-token"
      );
    });
  });

  describe("POST requests", () => {
    it("makes correct POST request with form-encoded body", async () => {
      mockOkResponse({ success: true });

      await client.post("/act_123/campaigns", { name: "Test Campaign" });

      const [url, , , options] = mockFetchWithTimeout.mock.calls[0];
      expect(url).not.toContain("access_token=");
      expect(options?.method).toBe("POST");
      expect((options?.headers as Record<string, string>)["Content-Type"]).toBe(
        "application/x-www-form-urlencoded"
      );
      expect((options?.headers as Record<string, string>)["Authorization"]).toBe(
        "Bearer test-access-token"
      );
    });
  });

  describe("DELETE requests", () => {
    it("makes correct DELETE request", async () => {
      mockOkResponse({});

      await client.delete("/123456");

      const [url, , , options] = mockFetchWithTimeout.mock.calls[0];
      expect(url).toContain("/123456");
      expect(options?.method).toBe("DELETE");
    });
  });

  describe("retry behavior", () => {
    it("retries on 429 Too Many Requests", async () => {
      mockErrorResponse(429, {
        error: { message: "Rate limit hit", type: "OAuthException", code: 4 },
      });
      mockOkResponse({ retried: true });

      const result = await client.get("/me");
      expect(result).toEqual({ retried: true });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it("retries on 5xx server errors", async () => {
      mockErrorResponse(500, {
        error: {
          message: "Internal Server Error",
          type: "OAuthException",
          code: 2,
        },
      });
      mockOkResponse({ retried: true });

      const result = await client.get("/me");
      expect(result).toEqual({ retried: true });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it("does NOT retry on 4xx client errors (e.g. 400)", async () => {
      mockErrorResponse(400, {
        error: {
          message: "Invalid parameter",
          type: "OAuthException",
          code: 100,
        },
      });

      await expect(client.get("/me")).rejects.toThrow("Invalid parameter");
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    // basis: live Graph v26.0 response to POST /act_{id}/ads on an account with
    // no payment method.
    it("surfaces Meta's own explanation of a refusal", async () => {
      mockErrorResponse(400, {
        error: {
          message: "Invalid parameter",
          type: "OAuthException",
          code: 100,
          error_subcode: 1359188,
          error_user_title: "No payment method",
          error_user_msg: "Update payment method.",
        },
      });

      await expect(client.get("/me")).rejects.toThrow(
        "Invalid parameter: No payment method: Update payment method."
      );
    });

    // basis: live Graph v26.0 response to POST /act_{id}/customaudiences before
    // the account accepted the custom audience terms.
    it("does not advise adding a scope when Meta explains a code 200 refusal", async () => {
      mockErrorResponse(400, {
        error: {
          message: "Permissions error",
          type: "OAuthException",
          code: 200,
          error_subcode: 1870090,
          error_user_title: "Custom audience terms not accepted",
          error_user_msg: "Agree to the custom audience terms.",
        },
      });

      await expect(client.get("/me")).rejects.toMatchObject({
        message: expect.stringContaining("Custom audience terms not accepted"),
        data: { nextAction: expect.stringContaining("Meta gave the reason") },
      });
    });

    it("retries a GET that Meta throttles with HTTP 400 + code 341", async () => {
      // Meta signals throttling in the body, not with 429. 4/17/341 are the codes
      // facebook-php-business-sdk maps to ThrottleException.
      mockErrorResponse(400, {
        error: { message: "Application limit reached", type: "OAuthException", code: 341 },
      });
      mockOkResponse({ retried: true });

      const result = await client.get("/me");
      expect(result).toEqual({ retried: true });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it.each([4, 17, 32, 341, 613, 80001, 80004])(
      "maps HTTP 400 + throttle code %i to RateLimited (POST is not re-sent on 400)",
      async (code) => {
        mockErrorResponse(400, {
          error: { message: "Throttled", type: "OAuthException", code },
        });

        const err = await client.post("/act_1/campaigns", { name: "x" }).catch((e) => e);
        expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      }
    );

    it("does NOT retry on 401 Unauthorized", async () => {
      mockErrorResponse(401, {
        error: {
          message: "Invalid token",
          type: "OAuthException",
          code: 190,
        },
      });

      await expect(client.get("/me")).rejects.toThrow("Invalid token");
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });
  });

  describe("object-not-loadable errors (code 100, subcode 33)", () => {
    it.each([
      "Unsupported get request. Please read the Graph API documentation",
      "Unsupported get request. Object with ID '0' does not exist, cannot be loaded due to missing permissions, or does not support this operation",
    ])("points at the ID, not at scopes or payload validation: %s", async (message) => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "",
        text: async () =>
          JSON.stringify({
            error: { message, type: "GraphMethodException", code: 100, error_subcode: 33 },
          }),
        headers: new Headers(),
      } as unknown as Response);

      const error = await client.get("/0").catch((e) => e);

      expect(error.message).toContain("request failed: 400 — Unsupported get request");
      expect(error.data.nextAction).toContain("the ID does not exist");
      expect(error.data.nextAction).not.toMatch(/ads_management|meta_validate_entity/);
    });
  });

  describe("token masking in errors", () => {
    it("error metadata URL does not contain raw access token", async () => {
      mockErrorResponse(400, {
        error: {
          message: "Bad request",
          type: "OAuthException",
          code: 100,
        },
      });

      try {
        await client.get("/me");
      } catch (error: any) {
        // The error metadata URL should never contain the raw token.
        // The base url is used (without access_token param), so the token
        // doesn't appear; the url.replace() call is a safety net.
        expect(error.data?.url).not.toContain("test-access-token");
      }
    });

    it("retry log messages mask access_token", async () => {
      // First request: retryable 429
      mockErrorResponse(429, {
        error: { message: "Rate limit", type: "OAuthException", code: 4 },
      });
      // Second request: success
      mockOkResponse({ ok: true });

      await client.get("/me");

      // The warn log for retry should contain masked URL
      const warnCall = mockLogger.warn.mock.calls.find(
        (call: any[]) => typeof call[1] === "string" && call[1].includes("Retrying")
      );
      if (warnCall) {
        expect(warnCall[0].url).not.toContain("test-access-token");
      }
    });
  });

  describe("URL sanitizer in fetchWithTimeout", () => {
    it("passes sanitizer as 5th argument to fetchWithTimeout", async () => {
      mockOkResponse();

      await client.get("/me");

      // The 5th argument to fetchWithTimeout should be the sanitizer function
      const sanitizer = mockFetchWithTimeout.mock.calls[0][4];
      expect(sanitizer).toBeTypeOf("function");

      // Verify the sanitizer masks access_token
      const sanitized = sanitizer!("https://graph.test/v21.0/me?access_token=SECRET&fields=id");
      expect(sanitized).toContain("access_token=***");
      expect(sanitized).not.toContain("SECRET");
    });
  });
});
