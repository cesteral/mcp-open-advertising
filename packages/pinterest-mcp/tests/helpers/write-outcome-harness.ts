// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444). Drives a tool through the
 * real HTTP transport, the real auth strategy, the real session services and the
 * real Pinterest client; only `fetch` is replaced, by the recorder in `wire.ts`,
 * so a test sees both the answer the client gets and how many requests left the
 * process.
 *
 * basis: the shapes are the ones the service already reads
 * (pinterest-service.ts `unwrapBatchWriteItem`, pinterest-wire-requests.test.ts):
 * batch endpoints answer `{ items: [{ data, exceptions }] }`, `POST /v5/pins`
 * answers the Pin, `POST /v5/media` the register answer. They are code-only
 * shapes, not re-verified against the vendor here.
 */

import { afterEach, beforeAll, beforeEach } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { PINTEREST_RETRY_CONFIG } from "../../src/services/pinterest/pinterest-http-client.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  installFetchStub,
  PINTEREST_HOST,
  TEST_ACCESS_TOKEN,
  AD_ACCOUNT_ID,
  type FetchStub,
  type WireRequest,
  type WireRoute,
} from "./wire.js";

export { PINTEREST_HOST, AD_ACCOUNT_ID };
export const AD = AD_ACCOUNT_ID;
export const CAMP = "1800123456789";
export const CAMP_2 = "1800123456790";
export const GROUP = "1700123456789";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "pinterest-mcp-test",
  port: 3011,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "pinterest-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "pinterest-mcp-test",
  pinterestApiBaseUrl: mcpConfig.pinterestApiBaseUrl,
  pinterestApiVersion: mcpConfig.pinterestApiVersion,
  pinterestRateLimitPerMinute: 1000,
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
  call(
    name: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<ToolResult>;
  /** Requests that wrote: every non-GET to Pinterest's API host. */
  writes(): WireRequest[];
  /** Every request to Pinterest's API host, as `METHOD path`. */
  trail(): string[];
  route(route: WireRoute): void;
}

/** A campaign as `GET /v5/ad_accounts/{id}/campaigns/{id}` returns it. */
export function campaignEntity(id: string, name = "Autumn"): Record<string, unknown> {
  return {
    id,
    ad_account_id: AD,
    name,
    status: "ACTIVE",
    objective_type: "AWARENESS",
    daily_spend_cap: 50_000_000,
  };
}

/** An ad group as `GET /v5/ad_accounts/{id}/ad_groups/{id}` returns it. */
export function groupEntity(id: string, bidMicros = 1_000_000): Record<string, unknown> {
  return {
    id,
    ad_account_id: AD,
    campaign_id: CAMP,
    name: "US 25-44",
    status: "ACTIVE",
    bid_in_micro_currency: bidMicros,
    budget_in_micro_currency: 20_000_000,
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
    // Retries (a throttle, a re-sent PATCH) are real in these tests, but not slow.
    saved = {
      initial: PINTEREST_RETRY_CONFIG.initialBackoffMs!,
      max: PINTEREST_RETRY_CONFIG.maxBackoffMs!,
    };
    PINTEREST_RETRY_CONFIG.initialBackoffMs = 1;
    PINTEREST_RETRY_CONFIG.maxBackoffMs = 2;
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
      PINTEREST_RETRY_CONFIG.initialBackoffMs = saved.initial;
      PINTEREST_RETRY_CONFIG.maxBackoffMs = saved.max;
    };
  });

  beforeEach(() => {
    rateLimiter.clear();
    // `GET /v5/user_account` (the session's validation of the token) is pre-routed.
    stub = installFetchStub();
    // The ad account, read for the currency of a budget snapshot.
    stub.route({
      method: "GET",
      host: PINTEREST_HOST,
      path: `/v5/ad_accounts/${AD}`,
      response: { id: AD, currency: "USD" },
    });
    // The entities every test reads before it writes.
    for (const [path, entity] of [
      [`/v5/ad_accounts/${AD}/campaigns/${CAMP}`, campaignEntity(CAMP)],
      [`/v5/ad_accounts/${AD}/campaigns/${CAMP_2}`, campaignEntity(CAMP_2, "Winter")],
      [`/v5/ad_accounts/${AD}/ad_groups/${GROUP}`, groupEntity(GROUP)],
    ] as const) {
      stub.route({ method: "GET", host: PINTEREST_HOST, path, response: entity });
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
    writes: () => stub.requests.filter((r) => r.host === PINTEREST_HOST && r.method !== "GET"),
    trail: () =>
      stub.requests.filter((r) => r.host === PINTEREST_HOST).map((r) => `${r.method} ${r.path}`),
    route: (r) => stub.route({ host: PINTEREST_HOST, ...r }),
    async call(name, args, meta) {
      const response = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
          authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
          "x-pinterest-advertiser-id": AD,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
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

/** The batch answer around one confirmed entity. */
export const confirmedItem = (entity: unknown) => okAnswer({ items: [{ data: entity }] });

/** An error answered with a real 4xx/5xx status and a Pinterest-shaped body. */
export const pinError =
  (status: number, message = "Rejected", code = 2) =>
  () =>
    json(status, { code, message });

/** An answer that is not Pinterest's: a proxy's plain text. */
export const plainAnswer =
  (status: number, text = "Bad Gateway") =>
  () =>
    new Response(text, { status, headers: { "content-type": "text/plain" } });

/** A 200 whose body is not JSON. */
export const unreadableAnswer = () => new Response("<html>oops", { status: 200 });

/** A 204 with no body. */
export const noContent = () => new Response(null, { status: 204 });

/** A request that never gets an answer. */
export const timeout = () => {
  throw new DOMException("The operation was aborted", "AbortError");
};

/** Pinterest processed the write, and the connection dropped before the reply. */
export const lostReply = (applied: { n: number }) => () => {
  applied.n++;
  throw new TypeError("fetch failed");
};
