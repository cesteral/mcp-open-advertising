import { describe, it, expect, vi, beforeEach } from "vitest";
import { AmazonDspBearerAuthStrategy } from "../../src/auth/amazon-dsp-auth-strategy.js";

const mockValidate = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/amazon-dsp-auth-adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/auth/amazon-dsp-auth-adapter.js")>();
  return {
    ...actual,
    AmazonDspAccessTokenAdapter: vi.fn().mockImplementation(function () {
      return {
        validate: mockValidate,
        userId: "test-advertiser",
        profileId: "profile_123",
        clientId: "",
        getAccessToken: vi.fn().mockResolvedValue("token123"),
      };
    }),
    AmazonDspRefreshTokenAdapter: vi.fn().mockImplementation(function () {
      return {
        validate: mockValidate,
        userId: "refresh-advertiser",
        profileId: "profile_456",
        clientId: "app123",
        getAccessToken: vi.fn().mockResolvedValue("refreshed_token"),
      };
    }),
  };
});

describe("AmazonDspBearerAuthStrategy", () => {
  const baseUrl = "https://advertising-api.amazon.com";

  beforeEach(() => {
    vi.clearAllMocks();
    mockValidate.mockResolvedValue(undefined);
  });

  it("sets authType to amazon-dsp-bearer (hyphen not underscore) on access token branch", async () => {
    const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
    const result = await strategy.verify({
      authorization: "Bearer static_token",
      "amazon-advertising-api-scope": "profile_123",
    });
    expect(result.authInfo.authType).toBe("amazon-dsp-bearer");
  });

  it("sets authType to amazon-dsp-bearer on refresh token branch", async () => {
    const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
    const result = await strategy.verify({
      "x-amazondsp-app-id": "app123",
      "x-amazondsp-app-secret": "secret456",
      "x-amazondsp-refresh-token": "refresh789",
      "amazon-advertising-api-scope": "profile_456",
    });
    expect(result.authInfo.authType).toBe("amazon-dsp-bearer");
  });

  // #447: a credential without a profile opens an account-unbound session, so
  // the client can list the advertisers the grant reaches.
  it("opens an account-unbound session when Amazon-Advertising-API-Scope is missing", async () => {
    const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
    const result = await strategy.verify({ authorization: "Bearer static_token" });
    expect(result.accountUnbound).toBe(true);
    const bound = await strategy.verify({
      authorization: "Bearer static_token",
      "amazon-advertising-api-scope": "profile_123",
    });
    expect(bound.accountUnbound).toBeUndefined();
  });

  // The app id is public, and the fingerprint alone keys a 2026-07-28
  // principal between full verifications: an id-only fingerprint let any
  // caller with the app id ride the last-authenticated user's services.
  describe("app-credential fingerprint binds every secret", () => {
    const creds = (overrides: Record<string, string> = {}) => ({
      "x-amazondsp-app-id": "shared-public-app-id",
      "x-amazondsp-app-secret": "the-real-secret",
      "x-amazondsp-refresh-token": "the-real-grant",
      "amazon-advertising-api-scope": "profile_456",
      ...overrides,
    });

    it("changes with the app secret", async () => {
      const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
      const real = await strategy.getCredentialFingerprint(creds());
      const forged = await strategy.getCredentialFingerprint(
        creds({ "x-amazondsp-app-secret": "guessed-secret" })
      );
      expect(forged).not.toBe(real);
    });

    it("changes with the user's grant", async () => {
      const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
      const real = await strategy.getCredentialFingerprint(creds());
      const other = await strategy.getCredentialFingerprint(
        creds({ "x-amazondsp-refresh-token": "another-users-grant" })
      );
      expect(other).not.toBe(real);
    });

    it("is stable for the same credentials", async () => {
      const strategy = new AmazonDspBearerAuthStrategy(baseUrl);
      expect(await strategy.getCredentialFingerprint(creds())).toBe(
        await strategy.getCredentialFingerprint(creds())
      );
    });
  });
});
