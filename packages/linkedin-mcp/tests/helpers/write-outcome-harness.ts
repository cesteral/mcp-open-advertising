// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444). Drives a tool through the
 * real HTTP transport, the real auth strategy, the real session services and the
 * real LinkedIn client; only `fetch` is replaced, by the recorder in `wire.ts`,
 * so a test sees both the answer the client gets and how many requests left the
 * process.
 *
 * basis: LinkedIn's error object `{ status, code, message }` (the shape of the
 * official linkedin-api-js-client's 429 QUOTA_EXCEEDED fixture, recorded in
 * platform-facts `linkedin.rate_limit_default`), a Rest.li CREATE answered 201
 * with no body and the key in `x-restli-id`, and a PARTIAL_UPDATE or DELETE
 * answered 204 (linkedin-http-client.ts `readLinkedInResponse`). Not exercised
 * against LinkedIn.
 */

import { afterEach, beforeAll, beforeEach } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { LINKEDIN_RETRY_CONFIG } from "../../src/services/linkedin/linkedin-http-client.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  installFetchStub,
  API_HOST,
  TEST_ACCESS_TOKEN,
  type FetchStub,
  type WireRoute,
} from "./wire.js";

export { API_HOST };
export const ACCOUNT = "urn:li:sponsoredAccount:512345678";
export const CAMPAIGN = "urn:li:sponsoredCampaign:123456789";
export const CAMPAIGN_PATH = "/rest/adAccounts/512345678/adCampaigns/123456789";
export const CAMPAIGNS_PATH = "/rest/adAccounts/512345678/adCampaigns";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "linkedin-mcp-test",
  port: 3006,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "linkedin-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "linkedin-mcp-test",
  linkedinApiBaseUrl: mcpConfig.linkedinApiBaseUrl,
  linkedinApiVersion: mcpConfig.linkedinApiVersion,
  linkedinRateLimitPerMinute: 1000,
  linkedinAccessToken: undefined,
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
  /** Requests that wrote: every non-GET to LinkedIn's API host. */
  writes(): ReturnType<FetchStub["to"]>;
  route(route: WireRoute): void;
}

/** Install the harness around every test of the enclosing `describe`. */
export function useHarness(): Harness {
  let stub!: FetchStub;
  let app: any;
  let shutdown!: () => Promise<void>;
  let priorElicit: string | undefined;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    // Retries (a throttle, a re-sent DELETE) are real in these tests, but not slow.
    const saved = {
      initial: LINKEDIN_RETRY_CONFIG.initialBackoffMs!,
      max: LINKEDIN_RETRY_CONFIG.maxBackoffMs!,
    };
    LINKEDIN_RETRY_CONFIG.initialBackoffMs = 1;
    LINKEDIN_RETRY_CONFIG.maxBackoffMs = 2;
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
      LINKEDIN_RETRY_CONFIG.initialBackoffMs = saved.initial;
      LINKEDIN_RETRY_CONFIG.maxBackoffMs = saved.max;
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
    writes: () => stub.requests.filter((r) => r.host === API_HOST && r.method !== "GET"),
    route: (r) => stub.route({ host: API_HOST, ...r }),
    async call(name, args) {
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

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** A PARTIAL_UPDATE or DELETE that LinkedIn answers 204. */
export const noContent = () => new Response(null, { status: 204 });

/** A 2xx with a JSON body. */
export const okJson = (body: unknown) => () => json(200, body);

/** A Rest.li CREATE: 201, no body, the new key in `x-restli-id`. */
export const created =
  (key = "123456789") =>
  () =>
    new Response("", { status: 201, headers: { "x-restli-id": key } });

/** An error in LinkedIn's own format. */
export const linkedinError =
  (status: number, code: string, message = "Rejected") =>
  () =>
    json(status, { status, code, message });

/** LinkedIn's throttle: 429 QUOTA_EXCEEDED. */
export const quotaExceeded = linkedinError(
  429,
  "QUOTA_EXCEEDED",
  "Resource level throttle reached"
);

/** An answer that is not LinkedIn's: a proxy's plain text. */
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

/** LinkedIn processed the write, and the connection dropped before the reply. */
export const lostReply = (applied: { n: number }) => () => {
  applied.n++;
  throw new TypeError("fetch failed");
};
