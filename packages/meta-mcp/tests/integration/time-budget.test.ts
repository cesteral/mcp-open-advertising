// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The caller's time budget (`cesteral/timeBudgetMs`, governance-layer#3689) on
 * `meta_update_entity`, through the real HTTP transport, auth strategy, session
 * services and Graph client; only `fetch` is replaced (tests/helpers/wire.ts).
 *
 * The key is sent in `params._meta`; the connector starts its own clock when the
 * request arrives. basis: the Graph throttle codes the client already treats as
 * the platform's own (4/17/32/613: `isMetaDefinitiveRejectionCode`), which are
 * the only ones a POST is re-sent after.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { TIME_BUDGET_META_KEY } from "@cesteral/shared";
import { mcpConfig } from "../../src/config/index.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  installFetchStub,
  GRAPH_HOST,
  TEST_ACCESS_TOKEN,
  type FetchStub,
} from "../helpers/wire.js";

const ADSET = "120200000000002";
const QUOTA_USER = "10150000000000001"; // the `/me` id the stub answers
const TRACE = "AbCdEf0123456789";
const ADSET_PATH = new RegExp(`/${ADSET}$`);

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "meta-mcp-test",
  port: 3005,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "meta-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "meta-mcp-test",
  metaApiBaseUrl: mcpConfig.metaApiBaseUrl,
  metaApiVersion: mcpConfig.metaApiVersion,
  metaRateLimitPerMinute: 200,
  metaAccessToken: undefined,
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

async function call(
  app: any,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>
) {
  const response = await app.request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++id,
      method: "tools/call",
      params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
    }),
  });
  const body = rpc(await response.text());
  return body.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, any>;
    _meta?: Record<string, any>;
  };
}

const update = (app: any, data: Record<string, unknown>, budgetMs?: unknown) =>
  call(
    app,
    "meta_update_entity",
    { entityType: "adSet", entityId: ADSET, data },
    budgetMs === undefined ? undefined : { [TIME_BUDGET_META_KEY]: budgetMs }
  );

const graphError = (code: number, message = "Invalid parameter") => ({
  error: { message, type: "OAuthException", code, fbtrace_id: TRACE },
});

const writes = (stub: FetchStub) =>
  stub.requests.filter((r) => r.host === GRAPH_HOST && r.method === "POST");
const adSetReads = (stub: FetchStub) =>
  stub.requests.filter(
    (r) => r.host === GRAPH_HOST && r.method === "GET" && ADSET_PATH.test(r.path)
  );

const throttle = () => ({
  error: {
    message: "Application request limit reached",
    type: "OAuthException",
    code: 17,
    fbtrace_id: TRACE,
  },
});

describe("meta_update_entity under a time budget", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;

  beforeEach(() => {
    rateLimiter.clear();
    stub = installFetchStub();
    stub.route({
      method: "GET",
      host: GRAPH_HOST,
      path: ADSET_PATH,
      response: { id: ADSET, name: "Prospecting", status: "ACTIVE", daily_budget: "2000" },
    });
    const server = createMcpHttpServer(config, logger);
    app = server.app;
    shutdown = server.shutdown;
  });

  afterEach(async () => {
    await shutdown();
    stub.restore();
    rateLimiter.clear();
  });

  it("is refused, with no request sent, when the budget runs out in the limiter queue", async () => {
    // Fill the user's window, so the write's admission is about a minute away.
    await rateLimiter.consume(`meta:user:${QUOTA_USER}`, mcpConfig.metaRateLimitPerMinute);

    const result = await update(app, { daily_budget: 3000 }, 30_000);

    expect(result.isError).toBe(true);
    expect(stub.requests.filter((r) => r.path.endsWith(ADSET))).toHaveLength(0);
    const outcome = writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    expect(outcome.evidence?.message).toContain("deadline_before_dispatch");
    const text = JSON.parse(result.content[0].text);
    expect(text.code).toBe(-32008);
    expect(text.data).toMatchObject({ reason: "deadline_before_dispatch", stage: "rate_limiter" });
  });

  it("is unknown, after one request, when the budget cannot cover the wait before a re-send", async () => {
    stub.route({
      method: "POST",
      host: GRAPH_HOST,
      path: ADSET_PATH,
      status: 429,
      response: throttle(),
      headers: { "Retry-After": "3" },
    });

    const result = await update(app, { daily_budget: 3000 }, 4_500);

    expect(result.isError).toBe(true);
    expect(writes(stub)).toHaveLength(1);
    const outcome = writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
    expect(JSON.parse(result.content[0].text).data).toMatchObject({
      reason: "deadline_after_dispatch",
      lastHttpStatus: 429,
    });
  });

  it("re-sends as before when there is no budget, and ignores an invalid one", async () => {
    for (const budget of [undefined, 0, -1, 1.5, "30000", 900_001]) {
      stub.requests.length = 0;
      rateLimiter.clear(); // each pass is its own call, not a queue behind the last
      let n = 0;
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: ADSET_PATH,
        // The platform's own throttle first, then success.
        status: () => (n === 0 ? 429 : 200),
        response: () => (++n === 1 ? throttle() : { success: true }),
        headers: { "Retry-After": "0" },
      });
      const result = await update(app, { daily_budget: 3000 }, budget);
      expect(result.isError, String(budget)).toBeFalsy();
      expect(writes(stub), String(budget)).toHaveLength(2);
      expect(writeOutcomeSchema.parse(result.structuredContent?.writeOutcome).state).toBe(
        "applied"
      );
    }
  }, 60_000);

  it("skips the after-snapshot read under a short budget and leaves the write's outcome as it was", async () => {
    stub.route({
      method: "POST",
      host: GRAPH_HOST,
      path: ADSET_PATH,
      response: { success: true },
      headers: { "x-fb-trace-id": TRACE },
    });

    const full = await update(app, { daily_budget: 3000 });
    const fullReads = adSetReads(stub).length;
    stub.requests.length = 0;

    const short = await update(app, { daily_budget: 3000 }, 3_500);

    expect(full.structuredContent?.after).toBeDefined();
    expect(short.isError).toBeFalsy();
    expect(short.structuredContent?.after).toBeUndefined();
    expect(short.structuredContent?.before).toBeDefined();
    expect(adSetReads(stub).length).toBe(fullReads - 1);
    expect(writes(stub)).toHaveLength(1);
    expect(writeOutcomeSchema.parse(short.structuredContent?.writeOutcome)).toEqual(
      writeOutcomeSchema.parse(full.structuredContent?.writeOutcome)
    );
  });
});
