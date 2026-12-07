import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ServiceAccountAuthAdapter,
  OAuth2RefreshTokenAuthAdapter,
  createGoogleAuthAdapter,
  parseCredentialsFromHeaders,
  getCredentialFingerprint,
} from "../../src/auth/google-auth.js";
import type {
  ServiceAccountCredentials,
  OAuth2RefreshCredentials,
} from "../../src/auth/google-auth.js";
import { isAuthSettingError } from "../../src/utils/mcp-errors.js";
import { createHash, createSign } from "crypto";

// ---------------------------------------------------------------------------
// Mock the crypto dynamic import used by ServiceAccountAuthAdapter.exchangeToken
// The source does `const crypto = await import("crypto")` then calls
// crypto.createSign("RSA-SHA256").update(...).sign(...)
// We mock createSign to avoid needing a real RSA private key.
// ---------------------------------------------------------------------------

vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return {
    ...actual,
    createSign: vi.fn(),
  };
});

// Cast mocked createSign so we can control its return value per test
const mockCreateSign = createSign as unknown as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Mock credentials
// ---------------------------------------------------------------------------

const MOCK_SA_CREDENTIALS: ServiceAccountCredentials = {
  type: "service_account",
  project_id: "test-project",
  private_key_id: "key123",
  private_key: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\n",
  client_email: "test@test.iam.gserviceaccount.com",
  client_id: "123456",
  auth_uri: "https://accounts.google.com/o/oauth2/auth",
  token_uri: "https://oauth2.googleapis.com/token",
  auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
  client_x509_cert_url:
    "https://www.googleapis.com/robot/v1/metadata/x509/test%40test.iam.gserviceaccount.com",
};

const MOCK_OAUTH2_CREDENTIALS: OAuth2RefreshCredentials = {
  type: "oauth2",
  clientId: "client-123",
  clientSecret: "secret-456",
  refreshToken: "refresh-789",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setupCreateSignMock() {
  mockCreateSign.mockReturnValue({
    update: vi.fn().mockReturnThis(),
    sign: vi.fn().mockReturnValue("mock-signature"),
  });
}

function mockFetchSuccess(token = "test-token", expiresIn = 3600) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ access_token: token, expires_in: expiresIn }),
  });
}

function mockFetchFailure(status = 401, statusText = "Unauthorized", body = "bad creds") {
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText,
    text: async () => body,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ServiceAccountAuthAdapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setupCreateSignMock();
    vi.stubGlobal("fetch", mockFetchSuccess());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("calls exchangeToken when no cached token", async () => {
    const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    const token = await adapter.getAccessToken();

    expect(token).toBe("test-token");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("returns cached token when not expired", async () => {
    const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    // First call populates cache
    await adapter.getAccessToken();
    expect(fetch).toHaveBeenCalledOnce();

    // Advance time by 30 minutes (well within 1h expiry minus 60s buffer)
    vi.advanceTimersByTime(30 * 60 * 1000);

    // Second call should use cache
    const token = await adapter.getAccessToken();
    expect(token).toBe("test-token");
    expect(fetch).toHaveBeenCalledOnce(); // still only one call
  });

  it("calls exchangeToken when token is within 60s of expiry", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ access_token: "token-1", expires_in: 3600 }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ access_token: "token-2", expires_in: 3600 }),
        })
    );

    const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    await adapter.getAccessToken();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Advance to within 60s of expiry (3600s - 59s = 3541s past)
    vi.advanceTimersByTime(3541 * 1000);

    const token = await adapter.getAccessToken();
    expect(token).toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("concurrent requests share the same pending auth (mutex behavior)", async () => {
    let resolveToken: (() => void) | undefined;
    const slowFetch = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveToken = () =>
          resolve({
            ok: true,
            json: async () => ({
              access_token: "shared-token",
              expires_in: 3600,
            }),
          });
      })
    );
    vi.stubGlobal("fetch", slowFetch);

    const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    // Fire three concurrent requests
    const p1 = adapter.getAccessToken();
    const p2 = adapter.getAccessToken();
    const p3 = adapter.getAccessToken();

    // Allow microtasks to progress (dynamic import("crypto") is async)
    // so exchangeToken reaches the fetch() call
    await vi.advanceTimersByTimeAsync(0);

    // Only one fetch should have been started
    expect(slowFetch).toHaveBeenCalledOnce();

    // Resolve the pending fetch
    resolveToken!();

    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    expect(t1).toBe("shared-token");
    expect(t2).toBe("shared-token");
    expect(t3).toBe("shared-token");
    expect(slowFetch).toHaveBeenCalledOnce();
  });

  it("throws on failed token exchange (non-ok response)", async () => {
    vi.stubGlobal("fetch", mockFetchFailure(400, "Bad Request", "invalid_grant"));

    const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    await expect(adapter.getAccessToken()).rejects.toThrow(
      /OAuth2 token exchange failed: 400 Bad Request/
    );
  });

  describe("validate", () => {
    it("resolves when token exchange succeeds", async () => {
      const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await expect(adapter.validate()).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("rejects when token exchange fails", async () => {
      vi.stubGlobal("fetch", mockFetchFailure(401, "Unauthorized", "bad creds"));

      const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await expect(adapter.validate()).rejects.toThrow(/OAuth2 token exchange failed/);
    });

    it("caches token — validate + getAccessToken = 1 fetch total", async () => {
      const adapter = new ServiceAccountAuthAdapter(MOCK_SA_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await adapter.validate();
      const token = await adapter.getAccessToken();

      expect(token).toBe("test-token");
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});

describe("OAuth2RefreshTokenAuthAdapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", mockFetchSuccess());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("calls refreshAccessToken when no cached token", async () => {
    const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    const token = await adapter.getAccessToken();
    expect(token).toBe("test-token");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("returns cached token when not expired", async () => {
    const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    await adapter.getAccessToken();
    expect(fetch).toHaveBeenCalledOnce();

    // Advance 30 minutes (within the 1h expiry minus 60s buffer)
    vi.advanceTimersByTime(30 * 60 * 1000);

    const token = await adapter.getAccessToken();
    expect(token).toBe("test-token");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("throws on failed refresh (non-ok response)", async () => {
    vi.stubGlobal("fetch", mockFetchFailure(401, "Unauthorized", "invalid_client"));

    const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
      "https://www.googleapis.com/auth/display-video",
    ]);

    await expect(adapter.getAccessToken()).rejects.toThrow(
      /OAuth2 refresh token exchange failed: 401 Unauthorized/
    );
  });

  describe("validate", () => {
    it("resolves when token refresh succeeds", async () => {
      const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await expect(adapter.validate()).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("rejects when token refresh fails", async () => {
      vi.stubGlobal("fetch", mockFetchFailure(401, "Unauthorized", "invalid_client"));

      const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await expect(adapter.validate()).rejects.toThrow(/OAuth2 refresh token exchange failed/);
    });

    it("caches token — validate + getAccessToken = 1 fetch total", async () => {
      const adapter = new OAuth2RefreshTokenAuthAdapter(MOCK_OAUTH2_CREDENTIALS, [
        "https://www.googleapis.com/auth/display-video",
      ]);

      await adapter.validate();
      const token = await adapter.getAccessToken();

      expect(token).toBe("test-token");
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});

describe("createGoogleAuthAdapter", () => {
  it("returns ServiceAccountAuthAdapter for service_account type", () => {
    const adapter = createGoogleAuthAdapter(MOCK_SA_CREDENTIALS, ["scope1"]);
    expect(adapter).toBeInstanceOf(ServiceAccountAuthAdapter);
    expect(adapter.credentialType).toBe("service_account");
  });

  it("returns OAuth2RefreshTokenAuthAdapter for oauth2 type", () => {
    const adapter = createGoogleAuthAdapter(MOCK_OAUTH2_CREDENTIALS, ["scope1"]);
    expect(adapter).toBeInstanceOf(OAuth2RefreshTokenAuthAdapter);
    expect(adapter.credentialType).toBe("oauth2");
  });
});

describe("parseCredentialsFromHeaders", () => {
  it("throws when X-Cesteral-Google-Auth-Type header is missing", () => {
    expect(() => parseCredentialsFromHeaders({})).toThrow(
      /Missing X-Cesteral-Google-Auth-Type header/
    );
  });

  it("parses service_account credentials from base64-encoded header", () => {
    const encoded = Buffer.from(JSON.stringify(MOCK_SA_CREDENTIALS)).toString("base64");

    const result = parseCredentialsFromHeaders({
      "x-cesteral-google-auth-type": "service_account",
      "x-cesteral-google-credentials": encoded,
    });

    expect(result.type).toBe("service_account");
    if (result.type === "service_account") {
      expect(result.client_email).toBe("test@test.iam.gserviceaccount.com");
      expect(result.private_key).toBe(MOCK_SA_CREDENTIALS.private_key);
    }
  });

  it("throws when X-Cesteral-Google-Credentials header is missing for service_account", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "service_account",
      })
    ).toThrow(/Missing X-Cesteral-Google-Credentials header/);
  });

  it("throws when X-Cesteral-Google-Credentials is invalid base64/JSON", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "service_account",
        "x-cesteral-google-credentials": "not-valid-base64!!!",
      })
    ).toThrow(/Invalid X-Cesteral-Google-Credentials/);
  });

  it("throws when service account JSON is missing required fields", () => {
    const incomplete = Buffer.from(
      JSON.stringify({ type: "service_account", project_id: "test" })
    ).toString("base64");

    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "service_account",
        "x-cesteral-google-credentials": incomplete,
      })
    ).toThrow(/missing client_email or private_key/);
  });

  it("parses oauth2 credentials from individual headers", () => {
    const result = parseCredentialsFromHeaders({
      "x-cesteral-google-auth-type": "oauth2",
      "x-cesteral-google-client-id": "client-123",
      "x-cesteral-google-client-secret": "secret-456",
      "x-cesteral-google-refresh-token": "refresh-789",
    });

    expect(result.type).toBe("oauth2");
    if (result.type === "oauth2") {
      expect(result.clientId).toBe("client-123");
      expect(result.clientSecret).toBe("secret-456");
      expect(result.refreshToken).toBe("refresh-789");
    }
  });

  it("throws when OAuth2 headers are missing", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "oauth2",
      })
    ).toThrow(/Missing required OAuth2 headers/);
  });

  it("names the next missing OAuth2 header, in the X-Cesteral-Google-* form", () => {
    expect(() => parseCredentialsFromHeaders({ "x-cesteral-google-auth-type": "oauth2" })).toThrow(
      "Missing required OAuth2 headers: X-Cesteral-Google-Client-Id, " +
        "X-Cesteral-Google-Client-Secret, X-Cesteral-Google-Refresh-Token"
    );
  });

  // Google's front end strips request headers named X-Google-* before they reach
  // a Cloud Run service, so the connectors read X-Cesteral-Google-* only. The old
  // names are not read at all: a request that still sends them is unauthenticated.
  it("rejects the old X-Google-* names (oauth2)", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-google-auth-type": "oauth2",
        "x-google-client-id": "client-123",
        "x-google-client-secret": "secret-456",
        "x-google-refresh-token": "refresh-789",
      })
    ).toThrow(/Missing X-Cesteral-Google-Auth-Type header/);
  });

  it("does not read old X-Google-* credential headers beside a new auth type", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "oauth2",
        "x-google-client-id": "client-123",
        "x-google-client-secret": "secret-456",
        "x-google-refresh-token": "refresh-789",
      })
    ).toThrow(/Missing required OAuth2 headers: X-Cesteral-Google-Client-Id/);
  });

  it("rejects the old X-Google-* names (service_account)", () => {
    const encoded = Buffer.from(JSON.stringify(MOCK_SA_CREDENTIALS)).toString("base64");
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "service_account",
        "x-google-credentials": encoded,
      })
    ).toThrow(/Missing X-Cesteral-Google-Credentials header/);
  });

  it("throws on invalid auth type", () => {
    expect(() =>
      parseCredentialsFromHeaders({
        "x-cesteral-google-auth-type": "magic",
      })
    ).toThrow(/Invalid X-Cesteral-Google-Auth-Type: "magic"/);
  });

  // #445: a malformed or missing setting beside a present credential is a 400
  // (InvalidRequest); a missing credential stays a 401.
  describe("setting vs credential errors (#445)", () => {
    it("an invalid auth type is a setting error", () => {
      const error = tryParse({ "x-cesteral-google-auth-type": "magic" });
      expect(isAuthSettingError(error)).toBe(true);
      expect((error as { code?: unknown }).code).toBe(-32600);
    });

    it("a missing auth type is not (no credential was presented)", () => {
      expect(isAuthSettingError(tryParse({}))).toBe(false);
    });

    it("only the client id missing is a setting error", () => {
      expect(
        isAuthSettingError(
          tryParse({
            "x-cesteral-google-auth-type": "oauth2",
            "x-cesteral-google-client-secret": "s",
            "x-cesteral-google-refresh-token": "r",
          })
        )
      ).toBe(true);
    });

    it("a missing secret is a credential error, even beside a missing client id", () => {
      expect(
        isAuthSettingError(
          tryParse({
            "x-cesteral-google-auth-type": "oauth2",
            "x-cesteral-google-refresh-token": "r",
          })
        )
      ).toBe(false);
    });

    function tryParse(headers: Record<string, string>): unknown {
      try {
        parseCredentialsFromHeaders(headers);
      } catch (error) {
        return error;
      }
      throw new Error("expected a throw");
    }
  });
});

describe("getCredentialFingerprint", () => {
  it("is stable for identical credentials", () => {
    expect(getCredentialFingerprint(MOCK_SA_CREDENTIALS)).toBe(
      getCredentialFingerprint({ ...MOCK_SA_CREDENTIALS })
    );
    expect(getCredentialFingerprint(MOCK_OAUTH2_CREDENTIALS)).toBe(
      getCredentialFingerprint({ ...MOCK_OAUTH2_CREDENTIALS })
    );
  });

  it("binds the fingerprint to the secret, not just the public identifier", () => {
    // The public identifier alone (client_email / clientId) must NOT determine
    // the fingerprint — otherwise anyone who knows the (public) identifier can
    // reproduce it and hijack a reused session. See security review Finding 1.
    const publicIdOnlySa = createHash("sha256")
      .update("test@test.iam.gserviceaccount.com")
      .digest("hex");
    expect(getCredentialFingerprint(MOCK_SA_CREDENTIALS)).not.toBe(publicIdOnlySa);

    const publicIdOnlyOauth = createHash("sha256").update("client-123").digest("hex");
    expect(getCredentialFingerprint(MOCK_OAUTH2_CREDENTIALS)).not.toBe(publicIdOnlyOauth);
  });

  it("changes when the service-account private key changes (proof-of-possession)", () => {
    const attacker: ServiceAccountCredentials = {
      ...MOCK_SA_CREDENTIALS,
      // Same public client_email, attacker-controlled private key.
      private_key: "-----BEGIN RSA PRIVATE KEY-----\nATTACKER\n-----END RSA PRIVATE KEY-----\n",
    };
    expect(getCredentialFingerprint(attacker)).not.toBe(
      getCredentialFingerprint(MOCK_SA_CREDENTIALS)
    );
  });

  it("changes when the OAuth2 client secret or refresh token changes", () => {
    const wrongSecret: OAuth2RefreshCredentials = {
      ...MOCK_OAUTH2_CREDENTIALS,
      clientSecret: "attacker-secret",
    };
    const wrongRefresh: OAuth2RefreshCredentials = {
      ...MOCK_OAUTH2_CREDENTIALS,
      refreshToken: "attacker-refresh",
    };
    expect(getCredentialFingerprint(wrongSecret)).not.toBe(
      getCredentialFingerprint(MOCK_OAUTH2_CREDENTIALS)
    );
    expect(getCredentialFingerprint(wrongRefresh)).not.toBe(
      getCredentialFingerprint(MOCK_OAUTH2_CREDENTIALS)
    );
  });
});
