import { describe, it, expect, vi, afterEach } from "vitest";
import { createGoogleAuthAdapter, type GoogleAuthAdapter } from "@cesteral/shared";
import { createGoogleAuthFromAdapter } from "../../src/services/bid-manager/auth-bridge.js";
import { DBM_SCOPE } from "../../src/utils/stdio-credentials.js";

function createMockAdapter(token = "test-access-token"): GoogleAuthAdapter {
  return {
    getAccessToken: vi.fn().mockResolvedValue(token),
    credentialType: "service_account",
    scopes: ["https://www.googleapis.com/auth/doubleclickbidmanager"],
  };
}

describe("createGoogleAuthFromAdapter", () => {
  it("provides Authorization headers via google-auth request flow", async () => {
    const adapter = createMockAdapter("bridge-token");
    const authClient = createGoogleAuthFromAdapter(adapter);

    const headers = await authClient.getRequestHeaders(
      "https://doubleclickbidmanager.googleapis.com"
    );
    const authorization =
      headers instanceof Headers
        ? (headers.get("authorization") ?? headers.get("Authorization"))
        : ((headers as Record<string, string>).authorization ??
          (headers as Record<string, string>).Authorization);

    expect(authorization).toBe("Bearer bridge-token");
    expect(adapter.getAccessToken).toHaveBeenCalledTimes(1);
  });

  it("supports direct access-token retrieval", async () => {
    const adapter = createMockAdapter("another-token");
    const authClient = createGoogleAuthFromAdapter(adapter);

    const tokenResponse = await authClient.getAccessToken();

    expect(tokenResponse?.token).toBe("another-token");
    expect(adapter.getAccessToken).toHaveBeenCalledTimes(1);
  });
});

describe("createGoogleAuthFromAdapter with an OAuth2 user refresh-token adapter", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exchanges the refresh token and sends the user's access token as the bearer", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: "user-access-token", expires_in: 3599 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createGoogleAuthAdapter(
      {
        type: "oauth2",
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
      },
      [DBM_SCOPE]
    );
    expect(adapter.credentialType).toBe("oauth2");

    const authClient = createGoogleAuthFromAdapter(adapter);
    const headers = await authClient.getRequestHeaders(
      "https://doubleclickbidmanager.googleapis.com"
    );
    const authorization =
      headers instanceof Headers
        ? (headers.get("authorization") ?? headers.get("Authorization"))
        : ((headers as Record<string, string>).authorization ??
          (headers as Record<string, string>).Authorization);

    expect(authorization).toBe("Bearer user-access-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init.method).toBe("POST");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe("client-id");
    expect(body.get("client_secret")).toBe("client-secret");
    expect(body.get("refresh_token")).toBe("refresh-token");
  });
});
