// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444). Drives a tool through the
 * real HTTP transport, the real auth strategy, the real session services and the
 * real Snapchat client; only `fetch` is replaced, by the recorder in `wire.ts`,
 * so a test sees both the answer the client gets and how many requests left the
 * process.
 *
 * basis: Snapchat's response envelope `{ request_status, request_id,
 * <collection>: [{ sub_request_status, <entity> }] }` as the client and service
 * already read it (snapchat-service.ts, snapchat-wire-requests.test.ts); the
 * shapes are code-only, not vendor-verified (platform-facts `snapchat.api_base`
 * is the only Snap fact the repo has read from the vendor).
 */

import { afterEach, beforeAll, beforeEach } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { SNAPCHAT_RETRY_CONFIG } from "../../src/services/snapchat/snapchat-http-client.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  installFetchStub,
  API_HOST,
  TEST_SNAPCHAT_TOKEN,
  TEST_SNAP_USER,
  type FetchStub,
  type WireRequest,
  type WireRoute,
} from "./wire.js";

export { API_HOST };
export const ACCOUNT = "8c4b0b9c-0000-4000-8000-00000000acc1";
export const CAMP = "c4a1d2e3-0000-4000-8000-0000000000c1";
export const CAMP_2 = "c4a1d2e3-0000-4000-8000-0000000000c2";
export const SQUAD = "5e7f0a1b-0000-4000-8000-0000000000a1";
export const REQUEST_ID = "5f3a9c1e-7b2d-4e8a-9c3f-2b1d6e4a8c70";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "snapchat-mcp-test",
  port: 3009,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "snapchat-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "snapchat-mcp-test",
  snapchatApiBaseUrl: mcpConfig.snapchatApiBaseUrl,
  snapchatRateLimitPerMinute: 1000,
  snapchatAccessToken: undefined,
  snapchatAdAccountId: undefined,
};

let id = 0;

/** The JSON-RPC response in a body that may be framed as SSE events (one per `data:` line). */
function rpc(text: string): any {
  const messages = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d.startsWith("{"))
    .map((d) => JSON.parse(d));
  const answer = messages.find((m) => "result" in m || "error" in m);
  return answer ?? JSON.parse(text);
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, any>;
  _meta?: Record<string, any>;
}

export interface Harness {
  stub: FetchStub;
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Requests that wrote: every non-GET to Snapchat's host. */
  writes(): WireRequest[];
  /** Every request to Snapchat's host, as `METHOD path`. */
  trail(): string[];
  route(route: WireRoute): void;
}

/** A campaign as `GET /v1/campaigns/{id}` returns it. */
export function campaignEntity(id: string, name = "Autumn"): Record<string, unknown> {
  return {
    id,
    name,
    ad_account_id: ACCOUNT,
    status: "ACTIVE",
    objective_v2_properties: { objective_v2_type: "TRAFFIC" },
    daily_budget_micro: 50_000_000,
    start_time: "2026-08-02T00:00:00.000Z",
  };
}

/** An ad squad as `GET /v1/adsquads/{id}` returns it. */
export function squadEntity(id: string, campaignId = CAMP): Record<string, unknown> {
  return {
    id,
    name: "US 25-44",
    status: "ACTIVE",
    campaign_id: campaignId,
    bid_strategy: "LOWEST_COST_WITH_MAX_BID",
    bid_micro: 1_000_000,
    daily_budget_micro: 20_000_000,
  };
}

/** Install the harness around every test of the enclosing `describe`. */
export function useHarness(): Harness {
  let stub!: FetchStub;
  let app: any;
  let shutdown!: () => Promise<void>;
  let priorElicit: string | undefined;
  let saved: { initial: number; max: number };

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    // Retries (a throttle, a re-sent PUT) are real in these tests, but not slow.
    saved = {
      initial: SNAPCHAT_RETRY_CONFIG.initialBackoffMs!,
      max: SNAPCHAT_RETRY_CONFIG.maxBackoffMs!,
    };
    SNAPCHAT_RETRY_CONFIG.initialBackoffMs = 1;
    SNAPCHAT_RETRY_CONFIG.maxBackoffMs = 2;
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
      SNAPCHAT_RETRY_CONFIG.initialBackoffMs = saved.initial;
      SNAPCHAT_RETRY_CONFIG.maxBackoffMs = saved.max;
    };
  });

  beforeEach(() => {
    rateLimiter.clear();
    stub = installFetchStub();
    // The session's own validation of the token.
    stub.route({
      method: "GET",
      host: API_HOST,
      path: "/v1/me",
      response: { request_status: "SUCCESS", me: { id: TEST_SNAP_USER, display_name: "Wire" } },
    });
    // The ad account, read for the currency of a budget snapshot.
    stub.route({
      method: "GET",
      host: API_HOST,
      path: `/v1/adaccounts/${ACCOUNT}`,
      response: {
        request_status: "SUCCESS",
        adaccounts: [
          { sub_request_status: "SUCCESS", adaccount: { id: ACCOUNT, currency: "USD" } },
        ],
      },
    });
    // The entities every test reads before it writes.
    for (const [path, key, entity] of [
      [`/v1/campaigns/${CAMP}`, "campaigns", campaignEntity(CAMP)],
      [`/v1/campaigns/${CAMP_2}`, "campaigns", campaignEntity(CAMP_2, "Winter")],
      [`/v1/adsquads/${SQUAD}`, "adsquads", squadEntity(SQUAD)],
    ] as const) {
      stub.route({
        method: "GET",
        host: API_HOST,
        path,
        response: {
          request_status: "SUCCESS",
          [key]: [
            {
              sub_request_status: "SUCCESS",
              [key === "campaigns" ? "campaign" : "adsquad"]: entity,
            },
          ],
        },
      });
    }
    const server = createMcpHttpServer(config, logger);
    app = server.app;
    shutdown = server.shutdown;
  });

  afterEach(async () => {
    await shutdown();
    stub.restore();
    rateLimiter.clear();
  });

  return {
    get stub() {
      return stub;
    },
    writes: () => stub.requests.filter((r) => r.host === API_HOST && r.method !== "GET"),
    trail: () =>
      stub.requests.filter((r) => r.host === API_HOST).map((r) => `${r.method} ${r.path}`),
    route: (r) => stub.route({ host: API_HOST, ...r }),
    async call(name, args) {
      const response = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
          authorization: `Bearer ${TEST_SNAPCHAT_TOKEN}`,
          "x-snapchat-advertiser-id": ACCOUNT,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const body = rpc(await response.text());
      return body.result as ToolResult;
    },
  };
}

export const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

// ─── Answers ─────────────────────────────────────────────────────────

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A 2xx answer with this body. */
export const okAnswer = (body: unknown) => () => json(200, body);

/** Snapchat's envelope around one confirmed entity. */
export const confirmedEntity = (collection: string, entityKey: string, entity: unknown) =>
  okAnswer({
    request_status: "SUCCESS",
    request_id: REQUEST_ID,
    [collection]: [{ sub_request_status: "SUCCESS", [entityKey]: entity }],
  });

/** An error answered with a real 4xx/5xx status and Snapchat's own error envelope. */
export const snapError =
  (status: number, message = "Rejected", code = "E1001") =>
  () =>
    json(status, {
      request_status: "ERROR",
      request_id: REQUEST_ID,
      debug_message: message,
      display_message: message,
      error_code: code,
    });

/** An answer that is not Snapchat's: a proxy's plain text. */
export const plainAnswer =
  (status: number, text = "Bad Gateway") =>
  () =>
    new Response(text, { status, headers: { "content-type": "text/plain" } });

/** A 200 whose body is not JSON. */
export const unreadableAnswer = () => new Response("<html>oops", { status: 200 });

/** A request that never gets an answer. */
export const timeout = () => {
  throw new DOMException("The operation was aborted", "AbortError");
};

/** Snapchat processed the write, and the connection dropped before the reply. */
export const lostReply = (applied: { n: number }) => () => {
  applied.n++;
  throw new TypeError("fetch failed");
};
