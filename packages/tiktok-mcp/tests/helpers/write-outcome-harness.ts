// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444). Drives a tool through the
 * real HTTP transport, the real auth strategy, the real session services and the
 * real TikTok client; only `fetch` is replaced, by the recorder in `wire.ts`, so
 * a test sees both the answer the client gets and how many requests left the
 * process.
 *
 * basis: TikTok's response envelope `{ code, message, data, request_id }`, a write
 * answered `code: 0` with the entity's data, and the error codes the client
 * already names (`tiktok-http-client.ts`, from the official SDK's
 * `tiktok_code.py`).
 */

import { afterEach, beforeAll, beforeEach } from "vitest";
import { writeOutcomeReaderSchema } from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { TIKTOK_RETRY_CONFIG } from "../../src/services/tiktok/tiktok-http-client.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  installFetchStub,
  TIKTOK_HOST,
  TEST_ACCESS_TOKEN,
  TEST_ADVERTISER_ID,
  type FetchStub,
  type WireRoute,
} from "./wire.js";

export { TIKTOK_HOST, TEST_ADVERTISER_ID };
export const V = `/open_api/${mcpConfig.tiktokApiVersion}`;
export const REQUEST_ID = "202612071234567890ABCDEF";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "tiktok-mcp-test",
  port: 3007,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "tiktok-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "tiktok-mcp-test",
  tiktokApiBaseUrl: mcpConfig.tiktokApiBaseUrl,
  tiktokApiVersion: mcpConfig.tiktokApiVersion,
  tiktokRateLimitPerMinute: 1000,
  tiktokAccessToken: undefined,
  tiktokAdvertiserId: undefined,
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
  /** Requests that wrote: every non-GET to TikTok's host. */
  writes(): ReturnType<FetchStub["to"]>;
  route(route: WireRoute): void;
}

/** Install the harness around every test of the enclosing `describe`. */
export function useHarness(): Harness {
  let stub!: FetchStub;
  let app: any;
  let shutdown!: () => Promise<void>;
  let saved: { initial: number; max: number };
  let priorElicit: string | undefined;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    // Retries (a throttle) are real in these tests, but not slow.
    saved = {
      initial: TIKTOK_RETRY_CONFIG.initialBackoffMs!,
      max: TIKTOK_RETRY_CONFIG.maxBackoffMs!,
    };
    TIKTOK_RETRY_CONFIG.initialBackoffMs = 1;
    TIKTOK_RETRY_CONFIG.maxBackoffMs = 2;
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
      TIKTOK_RETRY_CONFIG.initialBackoffMs = saved.initial;
      TIKTOK_RETRY_CONFIG.maxBackoffMs = saved.max;
    };
  });

  beforeEach(() => {
    rateLimiter.clear();
    stub = installFetchStub();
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
    writes: () => stub.requests.filter((r) => r.host === TIKTOK_HOST && r.method !== "GET"),
    route: (r) => stub.route({ host: TIKTOK_HOST, ...r }),
    async call(name, args) {
      const response = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
          authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
          "x-tiktok-advertiser-id": TEST_ADVERTISER_ID,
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
  writeOutcomeReaderSchema.parse(result.structuredContent?.writeOutcome);

// ─── Answers ─────────────────────────────────────────────────────────

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** TikTok's success envelope. */
export const okAnswer = (data: unknown) => () => json(200, { code: 0, message: "OK", data });

/** An error TikTok answers as HTTP 200 with a non-zero envelope code. */
export const envelopeError =
  (code: number, message = "Parameter error") =>
  () =>
    json(200, { code, message, data: {}, request_id: REQUEST_ID });

/** An error TikTok answers with a real 4xx/5xx status and its own envelope. */
export const httpEnvelopeError =
  (status: number, code: number, message = "Rejected") =>
  () =>
    json(status, { code, message, data: {}, request_id: REQUEST_ID });

/** An answer that is not TikTok's: a proxy's plain text. */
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

/** TikTok processed the write, and the connection dropped before the reply. */
export const lostReply = (applied: { n: number }) => () => {
  applied.n++;
  throw new TypeError("fetch failed");
};
