import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TikTokBearerAuthStrategy } from "../../src/auth/tiktok-auth-strategy.js";

// Mock fetchWithTimeout from shared
vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  const extractHeader = (
    headers: Record<string, string | string[] | undefined>,
    name: string
  ): string | undefined => {
    const key = Object.keys(headers).find(
      (candidate) => candidate.toLowerCase() === name.toLowerCase()
    );
    const value = key ? headers[key] : undefined;
    return Array.isArray(value) ? value[0] : value;
  };
  return { ...actual, extractHeader, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, isAuthSettingError } from "@cesteral/shared";
const mockFetchWithTimeout = vi.mocked(fetchWithTimeout);

const mockLogger: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

describe("TikTokBearerAuthStrategy", () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("verify()", () => {
    it("returns correct AuthResult shape when both headers are present", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          code: 0,
          message: "OK",
          data: { display_name: "Test Advertiser", email: "test@example.com" },
        }),
      } as unknown as Response);

      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const result = await strategy.verify({
        authorization: "Bearer test-tiktok-token",
        "x-tiktok-advertiser-id": "1234567890",
      });

      expect(result.authInfo).toMatchObject({
        authType: "tiktok-bearer",
      });
      expect(result.platformAuthAdapter).toBeDefined();
      expect(result.credentialFingerprint).toBeDefined();
      expect(result.credentialFingerprint).toHaveLength(32);
      expect(result.credentialFingerprint).toMatch(/^[0-9a-f]{32}$/);
    });

    it("throws when Authorization header is missing", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      await expect(strategy.verify({ "x-tiktok-advertiser-id": "1234567890" })).rejects.toThrow(
        "Missing required Authorization header"
      );
    });

    // #447: a credential without an account opens an account-unbound session.
    it("opens an account-unbound session when X-TikTok-Advertiser-Id is missing", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ code: 0, message: "OK", data: { display_name: "Test" } }),
      } as unknown as Response);
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const result = await strategy.verify({ authorization: "Bearer test-token" });
      expect(result.accountUnbound).toBe(true);
    });

    it("binds the session to the advertiser when the header is present", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ code: 0, message: "OK", data: { display_name: "Test" } }),
      } as unknown as Response);
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const result = await strategy.verify({
        authorization: "Bearer test-token",
        "x-tiktok-advertiser-id": "1234567890",
      });
      expect(result.accountUnbound).toBeUndefined();
    });

    it("throws on invalid token (TikTok code != 0)", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          code: 40001,
          message: "Access token expired",
          data: null,
        }),
      } as unknown as Response);

      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      await expect(
        strategy.verify({
          authorization: "Bearer bad-token",
          "x-tiktok-advertiser-id": "1234567890",
        })
      ).rejects.toThrow("TikTok token validation failed");
    });

    it("throws on HTTP error during validation", async () => {
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        text: async () => "Unauthorized",
      } as unknown as Response);

      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      await expect(
        strategy.verify({
          authorization: "Bearer bad-token",
          "x-tiktok-advertiser-id": "1234567890",
        })
      ).rejects.toThrow("TikTok token validation HTTP error");
    });
  });

  describe("verify() with refresh token credentials", () => {
    it("rejects X-TikTok-App-Id/Secret/Refresh-Token headers with a clear Unauthorized error", async () => {
      // TikTok documents no refresh endpoint: oauth2/access_token/ only takes
      // { app_id, secret, auth_code }. The strategy must fail at session
      // establishment with an actionable message and make no upstream call.
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      await expect(
        strategy.verify({
          authorization: "Bearer ignored-static-token",
          "x-tiktok-advertiser-id": "1234567890",
          "x-tiktok-app-id": "app-123",
          "x-tiktok-app-secret": "secret-456",
          "x-tiktok-refresh-token": "refresh-789",
        })
      ).rejects.toMatchObject({
        code: -32006,
        message: expect.stringContaining("refresh-token authentication is not supported"),
      });
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });
  });

  // #447: the app's id and secret beside a Bearer token (no refresh token) let
  // tiktok_list_advertisers list the advertisers the grant reaches.
  describe("verify() with app credentials beside the token", () => {
    const userInfoOk = () =>
      mockFetchWithTimeout.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ code: 0, message: "OK", data: { display_name: "Static User" } }),
      } as unknown as Response);

    it("opens an account-unbound session whose adapter carries the app credentials", async () => {
      userInfoOk();
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const result = await strategy.verify({
        authorization: "Bearer static-token",
        "x-tiktok-app-id": "app-123",
        "x-tiktok-app-secret": "app-secret",
      });
      expect(result.accountUnbound).toBe(true);
      expect((result.platformAuthAdapter as { appCredentials?: unknown }).appCredentials).toEqual({
        appId: "app-123",
        appSecret: "app-secret",
      });
      // Only the token is validated (user/info); the app secret is not sent anywhere here.
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(String(mockFetchWithTimeout.mock.calls[0]![0])).not.toContain("app-secret");
    });

    it("refuses an app id without its secret as a missing credential (401)", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const error = await strategy
        .verify({
          authorization: "Bearer static-token",
          "x-tiktok-advertiser-id": "1234567890",
          "x-tiktok-app-id": "app-123",
        })
        .catch((e: unknown) => e);
      expect(String(error)).toContain("X-TikTok-App-Secret is required");
      expect(isAuthSettingError(error)).toBe(false);
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });

    it("refuses a secret without its app id as a missing setting (400)", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const error = await strategy
        .verify({ authorization: "Bearer static-token", "x-tiktok-app-secret": "app-secret" })
        .catch((e: unknown) => e);
      expect(isAuthSettingError(error)).toBe(true);
      expect(String(error)).toContain("X-TikTok-App-Id is required");
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });

    it("a session opened with the token alone is not reused for the token plus an app", async () => {
      userInfoOk();
      userInfoOk();
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const tokenOnly = await strategy.verify({ authorization: "Bearer static-token" });
      const withApp = await strategy.verify({
        authorization: "Bearer static-token",
        "x-tiktok-app-id": "app-123",
        "x-tiktok-app-secret": "app-secret",
      });
      // The transport reuses a held session only for the same fingerprint, or for a widening
      // (session-widening.ts), which only jwt/oauth sessions can take: tiktok-bearer never.
      expect(withApp.credentialFingerprint).not.toBe(tokenOnly.credentialFingerprint);
      expect(withApp.authInfo.authType).toBe("tiktok-bearer");
    });
  });

  describe("getCredentialFingerprint()", () => {
    it("returns fingerprint without network call", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const fingerprint = await strategy.getCredentialFingerprint({
        authorization: "Bearer test-tiktok-token",
        "x-tiktok-advertiser-id": "1234567890",
      });

      expect(fingerprint).toBeDefined();
      expect(fingerprint).toHaveLength(32);
      expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);

      // No network call should have been made
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });

    it("returns consistent fingerprint for same token + advertiser ID", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const fp1 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token",
        "x-tiktok-advertiser-id": "1234567890",
      });
      const fp2 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token",
        "x-tiktok-advertiser-id": "1234567890",
      });
      expect(fp1).toBe(fp2);
    });

    it("returns different fingerprints for different advertiser IDs", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const fp1 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token",
        "x-tiktok-advertiser-id": "1111111111",
      });
      const fp2 = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token",
        "x-tiktok-advertiser-id": "2222222222",
      });
      expect(fp1).not.toBe(fp2);
    });
  });

  // The app id is public, and the fingerprint alone keys a 2026-07-28
  // principal between full verifications: an id-only fingerprint let any
  // caller with the app id ride the last-authenticated user's services.
  describe("app-credential fingerprint binds every secret", () => {
    const creds = (overrides: Record<string, string> = {}) => ({
      "x-tiktok-app-id": "shared-public-app-id",
      "x-tiktok-app-secret": "the-real-secret",
      "x-tiktok-refresh-token": "the-real-grant",
      "x-tiktok-advertiser-id": "1234567890",
      ...overrides,
    });

    it("changes with the app secret", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const real = await strategy.getCredentialFingerprint(creds());
      const forged = await strategy.getCredentialFingerprint(
        creds({ "x-tiktok-app-secret": "guessed-secret" })
      );
      expect(forged).not.toBe(real);
    });

    it("changes with the user's grant", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const real = await strategy.getCredentialFingerprint(creds());
      const other = await strategy.getCredentialFingerprint(
        creds({ "x-tiktok-refresh-token": "another-users-grant" })
      );
      expect(other).not.toBe(real);
    });

    it("beside an access token, changes with the app secret and with the app id", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      const withApp = (appId: string, secret: string) =>
        strategy.getCredentialFingerprint({
          authorization: "Bearer same-token",
          "x-tiktok-app-id": appId,
          "x-tiktok-app-secret": secret,
        });
      const tokenOnly = await strategy.getCredentialFingerprint({
        authorization: "Bearer same-token",
      });
      const real = await withApp("app-1", "secret-1");
      expect(await withApp("app-1", "secret-1")).toBe(real);
      expect(await withApp("app-1", "guessed-secret")).not.toBe(real);
      expect(await withApp("app-2", "secret-1")).not.toBe(real);
      expect(real).not.toBe(tokenOnly);
    });

    it("is stable for the same credentials", async () => {
      const strategy = new TikTokBearerAuthStrategy("https://business-api.tiktok.com", mockLogger);
      expect(await strategy.getCredentialFingerprint(creds())).toBe(
        await strategy.getCredentialFingerprint(creds())
      );
    });
  });
});
