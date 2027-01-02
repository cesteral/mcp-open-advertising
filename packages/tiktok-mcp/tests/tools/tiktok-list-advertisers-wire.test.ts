// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * tiktok_list_advertisers lists the advertisers a grant reaches (#447). Real
 * tool logic, services, HTTP client and access-token adapter; only `fetch` is
 * stubbed (tests/helpers/wire.ts), and the package's span helper is recorded so
 * the test sees exactly what is handed to tracing.
 *
 * basis: TikTok's official Business API SDK, tiktok/tiktok-business-api-sdk
 *   @ f809c396520df2d7b201a9ccc5378d822b728ed3:
 *   python_sdk/docs/AuthenticationApi.md — `oauth2_advertiser_get(app_id, secret, access_token)`,
 *     **GET** /open_api/v1.3/oauth2/advertiser/get/, "Get a list of advertisers that have granted
 *     you permission to manage their accounts";
 *   python_sdk/business_api_client/api/authentication_api.py — `query_params` app_id and secret,
 *     `header_params['Access-Token']`, no advertiser_id.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import pino from "pino";
import { Writable } from "node:stream";

const spans = vi.hoisted(
  () =>
    [] as Array<{ operation: string; entity: string | undefined; attrs: Record<string, unknown> }>
);
vi.mock("../../src/utils/platform.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/platform.js")>();
  return {
    ...actual,
    withTikTokApiSpan: async (
      operation: string,
      entity: string | undefined,
      fn: (span: unknown) => Promise<unknown>
    ) => {
      const record = { operation, entity, attrs: {} as Record<string, unknown> };
      spans.push(record);
      return fn({
        setAttribute: (k: string, v: unknown) => (record.attrs[k] = v),
        setAttributes: (a: Record<string, unknown>) => Object.assign(record.attrs, a),
        recordException: () => {},
        setStatus: () => {},
      });
    },
  };
});

import {
  isAccountFreeTool,
  runWithRequestContext,
  getRecordedUpstreamRequests,
} from "@cesteral/shared";
import { mcpConfig } from "../../src/config/index.js";
import { TikTokAccessTokenAdapter } from "../../src/auth/tiktok-auth-adapter.js";
import { createSessionServices, sessionServiceStore } from "../../src/services/session-services.js";
import {
  ListAdvertisersInputSchema,
  listAdvertisersLogic,
  listAdvertisersTool,
} from "../../src/mcp-server/tools/definitions/list-advertisers.tool.js";
import {
  installFetchStub,
  rateLimiter,
  TEST_ACCESS_TOKEN,
  TEST_ADVERTISER_ID,
  type FetchStub,
} from "../helpers/wire.js";

const APP = { appId: "7300000000000000001", appSecret: "tt-app-secret-value" };
const LIST_PATH = "/open_api/v1.3/oauth2/advertiser/get/";
const INFO_PATH = "/open_api/v1.3/advertiser/info/";
const ctx = { requestId: "wire-req", timestamp: "", operation: "test" } as any;

let stub: FetchStub;
let logLines: string[];

/** A session as the transport builds it, optionally bound and optionally carrying the app. */
function openSession(advertiserId: string, app?: typeof APP) {
  rateLimiter.clear();
  logLines = [];
  const logger = pino(
    { level: "debug" },
    new Writable({
      write(chunk, _enc, done) {
        logLines.push(String(chunk));
        done();
      },
    })
  );
  const auth = new TikTokAccessTokenAdapter(
    TEST_ACCESS_TOKEN,
    advertiserId,
    mcpConfig.tiktokApiBaseUrl,
    mcpConfig.tiktokApiVersion,
    app
  );
  const services = createSessionServices(
    auth,
    {
      baseUrl: mcpConfig.tiktokApiBaseUrl,
      reportPollIntervalMs: mcpConfig.tiktokReportPollIntervalMs,
      reportMaxPollAttempts: mcpConfig.tiktokReportMaxPollAttempts,
      apiVersion: mcpConfig.tiktokApiVersion,
    },
    logger,
    rateLimiter
  );
  sessionServiceStore.set("list-advertisers", services);
  return { sessionId: "list-advertisers" };
}

const call = (sdk: { sessionId: string }) =>
  listAdvertisersLogic(ListAdvertisersInputSchema.parse({}), ctx, sdk as never);

beforeEach(() => {
  spans.length = 0;
  stub = installFetchStub([
    {
      method: "GET",
      path: LIST_PATH,
      data: {
        list: [
          { advertiser_id: "7000000000000000001", advertiser_name: "Brand A" },
          { advertiser_id: "7000000000000000002", advertiser_name: "Brand B" },
        ],
      },
    },
    {
      method: "GET",
      path: INFO_PATH,
      data: { list: [{ advertiser_id: TEST_ADVERTISER_ID, name: "Bound", currency: "EUR" }] },
    },
  ]);
});

afterEach(() => {
  sessionServiceStore.delete("list-advertisers");
  rateLimiter.clear();
  stub.restore();
});

describe("tiktok_list_advertisers", () => {
  it("is account-free, so it runs on a session opened without an advertiser", () => {
    expect(isAccountFreeTool(listAdvertisersTool.name)).toBe(true);
  });

  it("with the app's credentials and no advertiser, lists the grant's advertisers", async () => {
    const result = await call(openSession("", APP));

    expect(stub.requests).toHaveLength(1);
    const req = stub.requests[0]!;
    expect(req.method).toBe("GET");
    expect(req.path).toBe(LIST_PATH);
    // app_id and secret are query params; the token is the Access-Token header; no advertiser.
    expect(req.query).toEqual({ app_id: APP.appId, secret: APP.appSecret });
    expect(req.headers["access-token"]).toBe(TEST_ACCESS_TOKEN);
    expect(req.body).toBeUndefined();

    expect(result.source).toBe("authorized");
    expect(result.count).toBe(2);
    expect(result.advertisers.map((a) => a.advertiser_id)).toEqual([
      "7000000000000000001",
      "7000000000000000002",
    ]);
  });

  describe("a bound session with the app's credentials", () => {
    const GRANT = [
      { advertiser_id: TEST_ADVERTISER_ID, advertiser_name: "Bound" },
      { advertiser_id: "7000000000000000002", advertiser_name: "Brand B" },
    ];

    it("lists the whole grant, its own advertiser with currency and time zone", async () => {
      stub.route({ method: "GET", path: LIST_PATH, data: { list: GRANT } });
      const result = await call(openSession(TEST_ADVERTISER_ID, APP));
      expect(stub.requests.map((r) => r.path)).toEqual([LIST_PATH, INFO_PATH]);
      expect(result.source).toBe("authorized");
      expect(result.advertisers).toEqual([
        { ...GRANT[0], name: "Bound", currency: "EUR" },
        GRANT[1],
      ]);
    });

    it("still lists the grant when the details cannot be read", async () => {
      stub.route({ method: "GET", path: LIST_PATH, data: { list: GRANT } });
      stub.route({ method: "GET", path: INFO_PATH, status: 400, data: {} });
      const result = await call(openSession(TEST_ADVERTISER_ID, APP));
      expect(result.advertisers).toEqual(GRANT);
    });
  });

  it("a bound session without them reads its own advertiser, as before", async () => {
    const result = await call(openSession(TEST_ADVERTISER_ID));
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]!.path).toBe(INFO_PATH);
    expect(stub.requests[0]!.query).toEqual({
      advertiser_id: TEST_ADVERTISER_ID,
      advertiser_ids: JSON.stringify([TEST_ADVERTISER_ID]),
    });
    expect(result).toMatchObject({ source: "bound", count: 1 });
  });

  it("a session with neither is refused before any request", async () => {
    await expect(call(openSession(""))).rejects.toMatchObject({
      code: -32600,
      message: expect.stringContaining("X-TikTok-App-Secret"),
      data: { reason: "account_not_selected" },
    });
    expect(stub.requests).toHaveLength(0);
  });
});

describe("the app secret is never written down", () => {
  it("is absent from the span, the logs, the upstream trail and the error of a failed listing", async () => {
    stub.route({ method: "GET", path: LIST_PATH, status: 400, data: {} });
    const sdk = openSession("", APP);

    const { error, trail } = await runWithRequestContext(ctx, async () => {
      const error = await call(sdk).catch((e: unknown) => e);
      return { error, trail: getRecordedUpstreamRequests() };
    });

    // The secret did leave the process, in the one place TikTok requires it.
    expect(stub.requests[0]!.query.secret).toBe(APP.appSecret);

    expect(spans).toHaveLength(1);
    expect(spans[0]!.attrs["http.url"]).toContain("secret=%5BREDACTED%5D");
    expect(JSON.stringify(spans)).not.toContain(APP.appSecret);

    expect(trail.length).toBeGreaterThan(0);
    expect(JSON.stringify(trail)).toContain("secret=%5BREDACTED%5D");
    expect(JSON.stringify(trail)).not.toContain(APP.appSecret);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(APP.appSecret);
    expect(JSON.stringify((error as { data?: unknown }).data)).toContain("secret=%5BREDACTED%5D");
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain(APP.appSecret);

    expect(logLines.join("")).not.toContain(APP.appSecret);
  });

  it("is absent from the retry log of a listing TikTok asked to retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stub.restore();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code: 0, message: "OK", data: { list: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      const pending = call(openSession("", APP));
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(result.source).toBe("authorized");
      const retryLines = logLines.filter((l) => l.includes("Retrying TikTok"));
      expect(retryLines).toHaveLength(1);
      expect(retryLines[0]).toContain("secret=%5BREDACTED%5D");
      expect(logLines.join("")).not.toContain(APP.appSecret);
      expect(JSON.stringify(spans)).not.toContain(APP.appSecret);
      fetchSpy.mockRestore();
    } finally {
      vi.useRealTimers();
      stub = installFetchStub();
    }
  });
});
