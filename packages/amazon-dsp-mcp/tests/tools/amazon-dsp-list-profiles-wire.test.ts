/**
 * Wire-request assertions for `amazon_dsp_list_profiles` (`GET /v2/profiles`).
 * Real tool logic, real session services and the real LwA refresh-token
 * adapter; only `globalThis.fetch` is stubbed.
 *
 * basis: Amazon Ads API, "Retrieve and use a profile ID",
 *   https://advertising.amazon.com/API/docs/en-us/guides/get-started/retrieve-profiles
 * GET /v2/profiles, in the regional host where the user manages advertising
 * accounts, takes `Amazon-Advertising-API-ClientId` and `Authorization: Bearer`
 * only (no scope header: there is no profile yet). Response: a bare JSON array
 * of { profileId, countryCode, currencyCode, timezone, accountInfo { marketplaceStringId,
 * id, type, name, validPaymentMethod } }; `[]` when the user has no advertising
 * accounts in the region. Regional hosts: advertising-api.amazon.com (NA),
 * advertising-api-eu.amazon.com (EU), advertising-api-fe.amazon.com (FE),
 * https://advertising.amazon.com/API/docs/en-us/reference/api-overview
 *
 * Nothing here has been exercised against Amazon; this proves the code sends
 * what the documentation describes, not that Amazon accepts it.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import pino from "pino";
import { mcpConfig } from "../../src/config/index.js";
import { AmazonDspRefreshTokenAdapter } from "../../src/auth/amazon-dsp-auth-adapter.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { createSessionServices, sessionServiceStore } from "../../src/services/session-services.js";
import {
  listProfilesLogic,
  listProfilesResponseFormatter,
} from "../../src/mcp-server/tools/definitions/list-profiles.tool.js";
import {
  installFetchStub,
  TEST_ACCESS_TOKEN,
  TEST_CREDENTIALS,
  type FetchStub,
} from "../helpers/wire.js";

const ctx = { requestId: "list-profiles-wire-req" } as any;
const HOSTS = {
  NA: "advertising-api.amazon.com",
  EU: "advertising-api-eu.amazon.com",
  FE: "advertising-api-fe.amazon.com",
} as const;

/** The getting-started guide's example response, with a second profile. */
const PROFILES_RESPONSE = [
  {
    profileId: 888888888,
    countryCode: "MX",
    currencyCode: "MXN",
    timezone: "America/Los_Angeles",
    accountInfo: {
      marketplaceStringId: "A1AM78C64UM0Y8",
      id: "ENTITY2Ihjasdjkeru",
      type: "vendor",
      name: "Name of the Account",
      validPaymentMethod: false,
    },
  },
  {
    profileId: 1234567890123456,
    countryCode: "US",
    currencyCode: "USD",
    timezone: "America/New_York",
    accountInfo: { marketplaceStringId: "ATVPDKIKX0DER", id: "ENTITYTEST123", type: "seller" },
  },
];

let stub: FetchStub;
const sessionId = "list-profiles-session";

/** An account-unbound session (no profile id yet) on the given regional host. */
function openSession(host: string) {
  const baseUrl = `https://${host}`;
  const auth = new AmazonDspRefreshTokenAdapter({ ...TEST_CREDENTIALS }, "", baseUrl);
  sessionServiceStore.set(
    sessionId,
    createSessionServices(
      auth,
      {
        baseUrl,
        reportPollIntervalMs: mcpConfig.amazonDspReportPollIntervalMs,
        reportMaxPollAttempts: mcpConfig.amazonDspReportMaxPollAttempts,
      },
      pino({ level: "silent" }),
      rateLimiter
    )
  );
  return { sessionId } as any;
}

function stubProfiles(host: string, response: unknown, status = 200) {
  stub.route({ method: "GET", host, path: "/v2/profiles", response, status });
}

beforeEach(() => {
  rateLimiter.clear();
  stub = installFetchStub();
});

afterEach(() => {
  sessionServiceStore.delete(sessionId);
  rateLimiter.clear();
  stub.restore();
});

describe("amazon_dsp_list_profiles — GET /v2/profiles", () => {
  it("sends the legacy client-id header and bearer token, no scope or account header, no body", async () => {
    stubProfiles(HOSTS.NA, PROFILES_RESPONSE);
    await listProfilesLogic({}, ctx, openSession(HOSTS.NA));

    const apiCalls = stub.requests.filter((r) => r.host !== "api.amazon.com");
    expect(apiCalls).toHaveLength(1);
    const [req] = apiCalls;
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`https://${HOSTS.NA}/v2/profiles`);
    expect(req.body).toBeUndefined();
    expect(req.headers["authorization"]).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
    expect(req.headers["amazon-advertising-api-clientid"]).toBe(TEST_CREDENTIALS.appId);
    expect(req.headers["amazon-advertising-api-scope"]).toBeUndefined();
    expect(req.headers["amazon-ads-clientid"]).toBeUndefined();
    expect(req.headers["amazon-ads-accountid"]).toBeUndefined();
  });

  it("returns each profile's id, country, currency, timezone, account info and marketplace", async () => {
    stubProfiles(HOSTS.NA, PROFILES_RESPONSE);
    const result = await listProfilesLogic({}, ctx, openSession(HOSTS.NA));

    expect(result.count).toBe(2);
    expect(result.profiles[0]).toEqual({
      profileId: "888888888",
      countryCode: "MX",
      currencyCode: "MXN",
      timezone: "America/Los_Angeles",
      marketplaceStringId: "A1AM78C64UM0Y8",
      accountInfo: {
        type: "vendor",
        id: "ENTITY2Ihjasdjkeru",
        name: "Name of the Account",
        validPaymentMethod: false,
      },
    });
    // An account that names no name or payment flag leaves them out, never invents them.
    expect(result.profiles[1].profileId).toBe("1234567890123456");
    expect(result.profiles[1].accountInfo).toEqual({ type: "seller", id: "ENTITYTEST123" });
    expect(result.profiles[1].marketplaceStringId).toBe("ATVPDKIKX0DER");

    const text = listProfilesResponseFormatter(result)[0].text;
    expect(text).toContain("888888888");
    expect(text).toContain("Name of the Account");
    expect(text).toContain("amazon_dsp_list_advertisers");
  });

  it("answers an empty list for a user with no advertising accounts in the region", async () => {
    stubProfiles(HOSTS.NA, []);
    const result = await listProfilesLogic({}, ctx, openSession(HOSTS.NA));

    expect(result.profiles).toEqual([]);
    expect(result.count).toBe(0);
    const text = listProfilesResponseFormatter(result)[0].text;
    expect(text).toContain("No profiles");
    expect(text).toContain("amazon_dsp_list_advertisers");
  });

  it.each([
    ["NA", HOSTS.NA],
    ["EU", HOSTS.EU],
    ["FE", HOSTS.FE],
  ] as const)("routes to the %s host the server is configured for", async (region, host) => {
    stubProfiles(host, PROFILES_RESPONSE);
    const result = await listProfilesLogic({}, ctx, openSession(host));

    const profileCalls = stub.requests.filter((r) => r.path === "/v2/profiles");
    expect(profileCalls.map((r) => r.host)).toEqual([host]);
    expect(result.region).toBe(region);
    expect(result.apiHost).toBe(host);
  });

  it("reports no region for a host that is not one of Amazon's three", async () => {
    stubProfiles("proxy.example.test", []);
    const result = await listProfilesLogic({}, ctx, openSession("proxy.example.test"));
    expect(result.region).toBeNull();
  });

  it.each([401, 403])("surfaces an Amazon %i as an error naming the credential", async (status) => {
    stubProfiles(HOSTS.NA, { code: "UNAUTHORIZED", details: "Not authorized" }, status);
    await expect(listProfilesLogic({}, ctx, openSession(HOSTS.NA))).rejects.toMatchObject({
      message: expect.stringContaining(String(status)),
    });
  });
});
