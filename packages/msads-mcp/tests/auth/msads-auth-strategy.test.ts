import { describe, it, expect, vi, beforeEach } from "vitest";
import { MsAdsBearerAuthStrategy } from "../../src/auth/msads-auth-strategy.js";

vi.mock("@cesteral/shared", async () => {
  const actual = await vi.importActual("@cesteral/shared");
  return {
    ...actual,
    fetchWithTimeout: vi.fn().mockResolvedValue({
      ok: true,
      // basis: MicrosoftDocs/Advertising customer-management-service/getuser.md Response JSON.
      json: async () => ({ User: { Id: 12345, UserName: "testuser" }, CustomerRoles: [] }),
    }),
  };
});

describe("MsAdsBearerAuthStrategy", () => {
  let strategy: MsAdsBearerAuthStrategy;

  beforeEach(() => {
    vi.clearAllMocks();
    strategy = new MsAdsBearerAuthStrategy();
  });

  it("extracts credentials from headers and returns AuthResult", async () => {
    const headers = {
      authorization: "Bearer test-token-123",
      "x-msads-developer-token": "dev-token-456",
      "x-msads-customer-id": "cust-789",
      "x-msads-account-id": "acct-012",
    };

    const result = await strategy.verify(headers);

    expect(result.authInfo.authType).toBe("msads-bearer");
    expect(result.platformAuthAdapter).toBeDefined();
    expect(result.credentialFingerprint).toBeDefined();
    expect(result.credentialFingerprint!.length).toBe(32);
  });

  it("throws when Authorization header is missing", async () => {
    const headers = {
      "x-msads-developer-token": "dev-token",
      "x-msads-customer-id": "cust-id",
      "x-msads-account-id": "acct-id",
    };

    await expect(strategy.verify(headers)).rejects.toThrow("Authorization");
  });

  it("throws when developer token is missing", async () => {
    const headers = {
      authorization: "Bearer test-token",
      "x-msads-customer-id": "cust-id",
      "x-msads-account-id": "acct-id",
    };

    await expect(strategy.verify(headers)).rejects.toThrow("Developer-Token");
  });

  // #447: without an account the session opens for account-free tools only;
  // the customer id stays required and is part of the principal.
  it("opens an account-unbound session when X-MSAds-Account-Id is missing", async () => {
    const base = {
      authorization: "Bearer test-token",
      "x-msads-developer-token": "dev-token",
      "x-msads-customer-id": "cust-1",
    };
    const result = await strategy.verify(base);
    expect(result.accountUnbound).toBe(true);
    const other = await strategy.verify({ ...base, "x-msads-customer-id": "cust-2" });
    expect(other.credentialFingerprint).not.toBe(result.credentialFingerprint);
    const bound = await strategy.verify({ ...base, "x-msads-account-id": "acct-1" });
    expect(bound.accountUnbound).toBeUndefined();
  });

  it("still requires the customer id", async () => {
    await expect(
      strategy.verify({ authorization: "Bearer t", "x-msads-developer-token": "d" })
    ).rejects.toThrow("X-MSAds-Customer-Id");
  });

  it("generates consistent fingerprints for same credentials", async () => {
    const headers = {
      authorization: "Bearer test-token",
      "x-msads-developer-token": "dev-token",
      "x-msads-customer-id": "cust-id",
      "x-msads-account-id": "acct-id",
    };

    const fp1 = await strategy.getCredentialFingerprint(headers);
    const fp2 = await strategy.getCredentialFingerprint(headers);
    expect(fp1).toBe(fp2);
  });
});
