import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LinkedInBearerAuthStrategy } from "../../src/auth/linkedin-auth-strategy.js";

// Mock fetchWithTimeout from shared
vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout } from "@cesteral/shared";
import { TEST_LINKEDIN_API_VERSION } from "../testkit/api-version.js";

/**
 * basis: LinkedIn Ad Account Users page (read 2026-11-16), "Find Ad Accounts
 * by Authenticated User": `GET /rest/adAccountUsers?q=authenticatedUser`
 * returns `{ elements: [{ account, user, role, … }], paging }`, `user` being
 * the token's member as a person URN.
 */
function accountUsersResponse(user: string) {
  return {
    elements: [{ account: "urn:li:sponsoredAccount:516413367", role: "VIEWER", user }],
    paging: { count: 1, links: [], start: 0, total: 1 },
  };
}

const mockFetchWithTimeout = vi.mocked(fetchWithTimeout);

const mockLogger: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

describe("LinkedInBearerAuthStrategy", () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("verify()", () => {
    it("returns correct AuthResult shape on valid token", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => accountUsersResponse("urn:li:person:person-abc123"),
      } as unknown as Response);

      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const result = await strategy.verify({
        authorization: "Bearer test-linkedin-token",
      });

      expect(result.authInfo).toEqual({
        clientId: "urn:li:person:person-abc123",
        subject: "urn:li:person:person-abc123",
        authType: "linkedin-bearer",
      });
      expect(result.platformAuthAdapter).toBeDefined();
      expect(result.credentialFingerprint).toBeDefined();
      expect(result.credentialFingerprint).toHaveLength(32);
      expect(result.credentialFingerprint).toMatch(/^[0-9a-f]{32}$/);
    });

    it("throws on invalid token (401 response)", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        text: async () => "Invalid access token",
      } as unknown as Response);

      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      await expect(strategy.verify({ authorization: "Bearer bad-token" })).rejects.toThrow(
        "LinkedIn token validation failed"
      );
    });

    it("throws when Authorization header is missing", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      await expect(strategy.verify({})).rejects.toThrow("Missing required Authorization header");
    });

    it("throws when Authorization header uses wrong scheme", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      await expect(strategy.verify({ authorization: "Basic dXNlcjpwYXNz" })).rejects.toThrow(
        "Authorization header must use Bearer scheme"
      );
    });
  });

  describe("verify() with refresh token credentials", () => {
    it("prefers refresh token flow when X-LinkedIn-Client-Id/Secret/Refresh-Token headers are present", async () => {
      // First call: token exchange (getAccessToken)
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "li-refreshed-token",
          expires_in: 5184000,
          refresh_token: "li-new-refresh",
        }),
      } as unknown as Response);
      // Second call: adAccountUsers validation
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => accountUsersResponse("urn:li:person:person-refresh-123"),
      } as unknown as Response);

      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const result = await strategy.verify({
        authorization: "Bearer ignored-static-token",
        "x-linkedin-client-id": "client-abc",
        "x-linkedin-client-secret": "secret-xyz",
        "x-linkedin-refresh-token": "refresh-123",
      });

      expect(result.authInfo).toEqual({
        clientId: "urn:li:person:person-refresh-123",
        subject: "urn:li:person:person-refresh-123",
        authType: "linkedin-bearer",
      });
      expect(result.platformAuthAdapter).toBeDefined();
      expect(result.credentialFingerprint).toBeDefined();
      expect(result.credentialFingerprint).toHaveLength(32);

      // 2 fetch calls: token exchange + adAccountUsers
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it("uses stable fingerprint based on clientId (not rotating token)", async () => {
      // Token exchange
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: "token-a", expires_in: 5184000 }),
      } as unknown as Response);
      // adAccountUsers
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => accountUsersResponse("urn:li:person:person-1"),
      } as unknown as Response);

      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const result = await strategy.verify({
        authorization: "Bearer any",
        "x-linkedin-client-id": "stable-client-id",
        "x-linkedin-client-secret": "secret",
        "x-linkedin-refresh-token": "refresh",
      });

      // Fingerprint should be based on clientId, not rotating access token
      const fpFromStrategy = await strategy.getCredentialFingerprint({
        authorization: "Bearer different-token",
        "x-linkedin-client-id": "stable-client-id",
        "x-linkedin-client-secret": "secret",
        "x-linkedin-refresh-token": "refresh",
      });
      expect(result.credentialFingerprint).toBe(fpFromStrategy);
    });

    it("falls back to static token when refresh credentials are incomplete", async () => {
      // Only client-id provided, missing secret + refresh — falls back to static
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => accountUsersResponse("urn:li:person:person-static"),
      } as unknown as Response);

      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const result = await strategy.verify({
        authorization: "Bearer static-token",
        "x-linkedin-client-id": "client-abc",
        // Missing client-secret and refresh-token
      });

      expect(result.authInfo.clientId).toBe("urn:li:person:person-static");
      // Only 1 fetch (adAccountUsers for static token)
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });
  });

  describe("getCredentialFingerprint()", () => {
    it("returns fingerprint without making a network call", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const fingerprint = await strategy.getCredentialFingerprint({
        authorization: "Bearer test-linkedin-token-for-fingerprint",
      });

      expect(fingerprint).toBeDefined();
      expect(fingerprint).toHaveLength(32);
      expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);

      // No network call should have been made
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });

    it("returns consistent fingerprint for same token", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const fp1 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token-value",
      });
      const fp2 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token-value",
      });
      expect(fp1).toBe(fp2);
    });

    it("returns different fingerprints for different tokens", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const fp1 = await strategy.getCredentialFingerprint({
        authorization: "Bearer token-aaa",
      });
      const fp2 = await strategy.getCredentialFingerprint({
        authorization: "Bearer token-bbb",
      });
      expect(fp1).not.toBe(fp2);
    });
  });

  // The app id is public, and the fingerprint alone keys a 2026-07-28
  // principal between full verifications: an id-only fingerprint let any
  // caller with the app id ride the last-authenticated user's services.
  describe("app-credential fingerprint binds every secret", () => {
    const creds = (overrides: Record<string, string> = {}) => ({
      "x-linkedin-client-id": "shared-public-app-id",
      "x-linkedin-client-secret": "the-real-secret",
      "x-linkedin-refresh-token": "the-real-grant",
      ...overrides,
    });

    it("changes with the app secret", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const real = await strategy.getCredentialFingerprint(creds());
      const forged = await strategy.getCredentialFingerprint(
        creds({ "x-linkedin-client-secret": "guessed-secret" })
      );
      expect(forged).not.toBe(real);
    });

    it("changes with the user's grant", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      const real = await strategy.getCredentialFingerprint(creds());
      const other = await strategy.getCredentialFingerprint(
        creds({ "x-linkedin-refresh-token": "another-users-grant" })
      );
      expect(other).not.toBe(real);
    });

    it("is stable for the same credentials", async () => {
      const strategy = new LinkedInBearerAuthStrategy(
        "https://api.linkedin.com",
        TEST_LINKEDIN_API_VERSION,
        mockLogger
      );
      expect(await strategy.getCredentialFingerprint(creds())).toBe(
        await strategy.getCredentialFingerprint(creds())
      );
    });
  });
});
