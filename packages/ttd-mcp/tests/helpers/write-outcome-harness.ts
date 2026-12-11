// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444). Drives a tool through the
 * real HTTP transport, the real auth strategy, the real session services and the
 * real TTD client; only `fetch` is replaced, by the recorder below, so a test
 * sees both the answer the client gets and how many requests left the process.
 *
 * basis: TTD REST answers the bare entity JSON, GraphQL answers `{ data, errors? }`
 * with HTTP 200 even for failures (TTD GraphQL API docs, "Mutation Errors", as
 * cited in ttd-service.ts); neither names an error-code format this package relies on.
 */

import { vi, afterEach, beforeAll, beforeEach } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { rateLimiter } from "../../src/utils/platform.js";
import { TTD_RETRY_CONFIG } from "../../src/services/ttd/ttd-http-client.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";

export const API = "https://api.example.test/v3";
export const API_HOST = new URL(API).host;
export const API_PREFIX = new URL(API).pathname;
export const GQL = "https://graphql.example.test/graphql";
export const GQL_HOST = new URL(GQL).host;
export const PRODUCTION_GQL = "https://desk.thetradedesk.com/graphql";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };

const baseConfig: any = {
  serviceName: "ttd-mcp-test",
  port: 3003,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "ttd-token",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "ttd-mcp-test",
  ttdApiBaseUrl: API,
  ttdGraphqlUrl: GQL,
  ttdRateLimitPerMinute: 1000,
  ttdApiToken: undefined,
};

let id = 0;

function rpc(text: string): any {
  const messages = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d.startsWith("{"))
    .map((d) => JSON.parse(d));
  return messages.find((m) => "result" in m || "error" in m) ?? JSON.parse(text);
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, any>;
}

export interface Wire {
  method: string;
  host: string;
  path: string;
  body: any;
}

type Respond = (req: Wire) => Response | Promise<Response>;

interface Route {
  method?: string;
  host?: string;
  path: string | RegExp;
  match?: (req: Wire) => boolean;
  respond: Respond;
}

export interface Harness {
  requests: Wire[];
  /** Requests that wrote: every non-GET to the TTD hosts (GraphQL counts: it is a POST). */
  writes(): Wire[];
  route(route: Route): void;
  /** `meta` is sent as the request's `params._meta` (the time budget, say). */
  call(
    name: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<ToolResult>;
}

export interface HarnessOptions {
  graphqlUrl?: string;
  /** The REST base URL (default {@link API}); a TTD host makes a TTD 429 a refusal (#493). */
  apiUrl?: string;
}

/** A REST base URL on TTD's own domain, for the definitive 429 (#493). */
export const TTD_API = "https://api.thetradedesk.com/v3";
export const TTD_API_HOST = new URL(TTD_API).host;

export function useHarness(options: HarnessOptions = {}): Harness {
  const apiHost = new URL(options.apiUrl ?? API).host;
  const gqlHost = new URL(options.graphqlUrl ?? GQL).host;
  const routes: Route[] = [];
  const requests: Wire[] = [];
  let app: any;
  let shutdown!: () => Promise<void>;
  let priorElicit: string | undefined;
  let saved: { initial: number; max: number };

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    saved = { initial: TTD_RETRY_CONFIG.initialBackoffMs!, max: TTD_RETRY_CONFIG.maxBackoffMs! };
    TTD_RETRY_CONFIG.initialBackoffMs = 1;
    TTD_RETRY_CONFIG.maxBackoffMs = 2;
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
      TTD_RETRY_CONFIG.initialBackoffMs = saved.initial;
      TTD_RETRY_CONFIG.maxBackoffMs = saved.max;
    };
  });

  beforeEach(() => {
    rateLimiter.clear();
    routes.length = 0;
    requests.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      let body: unknown = init?.body;
      if (typeof body === "string") {
        try {
          body = JSON.parse(body);
        } catch {
          /* keep the text */
        }
      }
      const req: Wire = {
        method: (init?.method ?? "GET").toUpperCase(),
        host: parsed.host,
        path: parsed.pathname,
        body,
      };
      requests.push(req);
      const route = [...routes].reverse().find((r) => {
        if (r.method && r.method !== req.method) return false;
        if (r.host && r.host !== req.host) return false;
        if (typeof r.path === "string" ? r.path !== req.path : !r.path.test(req.path)) return false;
        return r.match ? r.match(req) : true;
      });
      if (!route) return json(200, {});
      // A real fetch sets `url` to where the answer came from (#493: the TTD
      // 429 rule reads it). An answer a responder already gave a URL, such as
      // `redirectedTo`, keeps it.
      const response = await route.respond(req);
      if (!response.url) Object.defineProperty(response, "url", { value: url });
      return response;
    });
    const server = createMcpHttpServer(
      {
        ...baseConfig,
        ttdApiBaseUrl: options.apiUrl ?? API,
        ttdGraphqlUrl: options.graphqlUrl ?? GQL,
      },
      logger
    );
    app = server.app;
    shutdown = server.shutdown;
  });

  afterEach(async () => {
    await shutdown();
    vi.restoreAllMocks();
    rateLimiter.clear();
  });

  return {
    requests,
    // The auth adapter validates the token with `{ __typename }` on connect: not a write.
    writes: () =>
      requests.filter(
        (r) =>
          (r.host === apiHost || r.host === gqlHost) &&
          r.method !== "GET" &&
          (r.body as any)?.query !== "{ __typename }"
      ),
    route: (r) => routes.push(r),
    async call(name, args, meta) {
      const response = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
          "ttd-auth": "test-direct-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
        }),
      });
      return rpc(await response.text()).result as ToolResult;
    },
  };
}

export const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

// ─── Answers ─────────────────────────────────────────────────────────

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export const ok =
  (body: unknown): Respond =>
  () =>
    json(200, body);
export const status =
  (code: number, body: unknown = { Message: "failed" }): Respond =>
  () =>
    json(code, body);
export const plain =
  (code: number, text = "Bad Gateway"): Respond =>
  () =>
    new Response(text, { status: code, headers: { "content-type": "text/plain" } });
export const unreadable: Respond = () => new Response("<html>oops", { status: 200 });
export const timeout: Respond = () => {
  throw new DOMException("The operation was aborted", "AbortError");
};
/** TTD processed the write, and the connection dropped before the reply. */
export const lostReply =
  (applied: { n: number }): Respond =>
  () => {
    applied.n++;
    throw new TypeError("fetch failed");
  };
/** Answers each request in turn with the next responder, then repeats the last. */
export const sequence = (...responders: Respond[]): Respond => {
  let i = 0;
  return (req) => responders[Math.min(i++, responders.length - 1)]!(req);
};

/** A route predicate: the GraphQL document names `operation`. */
export const gql = (operation: string) => (req: Wire) =>
  new RegExp(`\\b${operation}\\s*[({]`).test(String((req.body as any)?.query ?? ""));

/** A 429 that asks for no wait (`Retry-After: 0`), so the client re-sends a PUT. */
export const throttledNow =
  (body: unknown = { Message: "Rate limit exceeded" }): Respond =>
  () =>
    new Response(JSON.stringify(body), {
      status: 429,
      headers: { "content-type": "application/json", "Retry-After": "0" },
    });

/**
 * The answer a fetch gives after following a redirect to `finalUrl` (#493):
 * `redirected` is true and `url` is the final URL, not the one requested.
 */
export const redirectedTo =
  (finalUrl: string, respond: Respond): Respond =>
  async (req) => {
    const response = await respond(req);
    Object.defineProperty(response, "redirected", { value: true });
    Object.defineProperty(response, "url", { value: finalUrl });
    return response;
  };
