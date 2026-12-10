// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * #502: a TikTok token whose authorizing user's role on the advertiser is too
 * low (40001 "No permission to operate advertiser"), or whose app lacks the
 * endpoint's scope, gets a typed Forbidden error with the fix in plain words,
 * and the call is made exactly once.
 *
 * basis: TikTok "Marketing API Authorization FAQs", "Common error messages"
 * (https://business-api.tiktok.com/portal/docs/marketing-api-authorization-faqs/v1.3).
 * The messages below are the FAQ's own; the advertiser id is a placeholder.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout, JsonRpcErrorCode } from "@cesteral/shared";
const mockFetchWithTimeout = vi.mocked(fetchWithTimeout);

import { TikTokHttpClient } from "../../src/services/tiktok/tiktok-http-client.js";
import {
  TIKTOK_AUTHORIZATION_FAQ_URL,
  TikTokAccessError,
  TikTokAdvertiserRoleError,
  TikTokAppScopeError,
  classifyTikTokAccessError,
} from "../../src/services/tiktok/access-errors.js";
import type { TikTokAuthAdapter } from "../../src/auth/tiktok-auth-adapter.js";

const ADVERTISER_ID = "1234567890";
const BASE_URL = "https://business-api.tiktok.com";
const TOKEN = "test-access-token";

/** The live test's message (2026-12-09), and the FAQ's two wordings of the same cause. */
const ROLE_MESSAGES = [
  "No permission to operate advertiser",
  `You don't have permission to operate advertiser ${ADVERTISER_ID}`,
  `Insufficient advertiser permission: Please ask the BC admin with resource permission to grant access to the advertisers (adv_id:${ADVERTISER_ID}).`,
];
const SCOPE_MESSAGE =
  "Advertiser does not grant you the permission for /open_api/v1.3/campaign/update/";

const mockAuthAdapter: TikTokAuthAdapter = {
  getAccessToken: vi.fn().mockResolvedValue(TOKEN),
  validate: vi.fn().mockResolvedValue(undefined),
  userId: "test-user",
  advertiserId: ADVERTISER_ID,
};

const mockLogger: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

function envelope(code: number, message: string) {
  // Same answer every time: a retry would get it again, and the call count shows it.
  mockFetchWithTimeout.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ code, message, data: {}, request_id: "req-1" }),
    headers: new Headers(),
  } as unknown as Response);
}

function httpEnvelope(status: number, code: number, message: string) {
  const body = JSON.stringify({ code, message, data: {}, request_id: "req-1" });
  mockFetchWithTimeout.mockResolvedValue({
    ok: false,
    status,
    statusText: "Forbidden",
    text: async () => body,
    json: async () => JSON.parse(body),
    headers: new Headers(),
  } as unknown as Response);
}

async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("classifyTikTokAccessError (#502)", () => {
  it.each(ROLE_MESSAGES)("reads 40001 %j as the authorizing user's role", (message) => {
    expect(classifyTikTokAccessError(40001, message)).toBe("advertiser_role_insufficient");
  });

  it("reads the FAQ's scope message as the app's scope, on 40001 too", () => {
    expect(classifyTikTokAccessError(40001, SCOPE_MESSAGE)).toBe("app_scope_not_granted");
  });

  it("reads every 40130 SCOPE_NOT_AUTHORIZED as the app's scope", () => {
    expect(classifyTikTokAccessError(40130, "anything")).toBe("app_scope_not_granted");
    expect(classifyTikTokAccessError(40130, undefined)).toBe("app_scope_not_granted");
  });

  it("leaves other 40001 permissions (the Return codes example is a catalog) and other codes untyped", () => {
    expect(
      classifyTikTokAccessError(40001, "You don't have permission to operate this catalog:123")
    ).toBeUndefined();
    expect(classifyTikTokAccessError(40001, undefined)).toBeUndefined();
    expect(classifyTikTokAccessError(40003, ROLE_MESSAGES[0])).toBeUndefined();
    expect(classifyTikTokAccessError(40002, SCOPE_MESSAGE)).toBeUndefined();
  });
});

describe("TikTokHttpClient access errors (#502)", () => {
  let client: TikTokHttpClient;

  beforeEach(() => {
    client = new TikTokHttpClient(mockAuthAdapter, ADVERTISER_ID, BASE_URL, mockLogger);
    mockFetchWithTimeout.mockReset();
    vi.mocked(mockAuthAdapter.getAccessToken).mockResolvedValue(TOKEN);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(ROLE_MESSAGES)(
    "types 40001 %j as TikTokAdvertiserRoleError and makes exactly one call",
    async (message) => {
      envelope(40001, message);

      const error = await caught(
        client.post("/open_api/v1.3/campaign/update/", { campaign_id: "1" })
      );

      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(TikTokAdvertiserRoleError);
      expect(error).toBeInstanceOf(TikTokAccessError);
      expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
      expect(error.tiktokErrorType).toBe("advertiser_role_insufficient");
      expect(error.message).toMatch(/authorizing user's role on this advertiser is too low/);
      expect(error.message).toContain("TikTok code 40001");
      expect(error.data).toMatchObject({
        tiktokErrorType: "advertiser_role_insufficient",
        tiktokCode: 40001,
        tiktokRequestId: "req-1",
        httpStatus: 200,
        retryable: false,
        docsUrl: TIKTOK_AUTHORIZATION_FAQ_URL,
      });
      expect(error.data.nextAction).toMatch(/Business Center admin/);
      expect(error.data.nextAction).toMatch(/authorized again by a user who already has that role/);
      expect(error.data.nextAction).toContain(TIKTOK_AUTHORIZATION_FAQ_URL);
      expect(error.data.nextAction).not.toMatch(/Renew the TikTok access token/);
    }
  );

  it.each([
    [40130, "Scope not authorized"],
    [40001, SCOPE_MESSAGE],
  ])("types %i %j as TikTokAppScopeError and makes exactly one call", async (code, message) => {
    envelope(code, message);

    const error = await caught(
      client.post("/open_api/v1.3/campaign/update/", { campaign_id: "1" })
    );

    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(TikTokAppScopeError);
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.message).toMatch(/app's scope does not cover this endpoint; re-authorize/);
    expect(error.data).toMatchObject({
      tiktokErrorType: "app_scope_not_granted",
      tiktokCode: code,
      retryable: false,
      docsUrl: TIKTOK_AUTHORIZATION_FAQ_URL,
    });
    expect(error.data.nextAction).toMatch(/app's scopes/);
    expect(error.data.nextAction).toMatch(/authorize the app again/);
  });

  it("makes one call on a read too", async () => {
    envelope(40001, ROLE_MESSAGES[0]);

    const error = await caught(client.get("/open_api/v1.3/campaign/get/"));

    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(TikTokAdvertiserRoleError);
  });

  it("types the same error on a real 403 in TikTok's envelope, and makes one call", async () => {
    httpEnvelope(403, 40001, ROLE_MESSAGES[0]);

    const error = await caught(
      client.post("/open_api/v1.3/campaign/update/", { campaign_id: "1" })
    );

    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.data).toMatchObject({
      tiktokErrorType: "advertiser_role_insufficient",
      tiktokCode: 40001,
      httpStatus: 403,
      retryable: false,
      docsUrl: TIKTOK_AUTHORIZATION_FAQ_URL,
    });
    expect(error.data.nextAction).toMatch(/Business Center admin/);
  });

  it("puts no access token in the message or data", async () => {
    envelope(40001, ROLE_MESSAGES[1]);

    const error = await caught(client.get("/open_api/v1.3/campaign/get/"));

    expect(JSON.stringify({ message: error.message, data: error.data })).not.toContain(TOKEN);
  });

  it("leaves an unrelated 40001 with the generic permission hint", async () => {
    envelope(40001, "You don't have permission to operate this catalog:123");

    const error = await caught(client.get("/open_api/v1.3/campaign/get/"));

    expect(error).not.toBeInstanceOf(TikTokAccessError);
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.data.tiktokErrorType).toBeUndefined();
    expect(error.data.nextAction).toMatch(/Ads Management scopes/);
  });
});
