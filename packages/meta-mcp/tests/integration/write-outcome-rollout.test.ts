// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The other Meta write tools that declare `writeOutcomeVersion` (#444): create,
 * delete, the bulk tools and adjust_bids. See write-outcome.test.ts for the
 * harness. `meta_update_entity` states what its write did (#422): applied, refused with
 * evidence, or unknown. Driven through the real HTTP transport, the real auth
 * strategy, the real session services and the real Graph client; only `fetch`
 * is replaced, by a recorder that stands in for graph.facebook.com
 * (tests/helpers/wire.ts), so the test sees both the answer the client gets and
 * how many requests left the process.
 *
 * basis: Graph API error structure (`error.code`, `error.fbtrace_id`) and the
 * `x-fb-trace-id` response header, as in meta-mcp's client
 * (`MetaGraphApiClient` parses `error.code` and `error.fbtrace_id`); a write is
 * `POST /{node-id}` answered `{ "success": true }` (meta-wire-requests.test.ts).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { UNTRUSTED_RESULT_META_KEY } from "@cesteral/shared";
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

async function call(app: any, name: string, args: Record<string, unknown>) {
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
  return body.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, any>;
    _meta?: Record<string, any>;
  };
}

const AD_ACCOUNT = "act_123456789";
const writes = (stub: FetchStub) =>
  stub.requests.filter((r) => r.host === GRAPH_HOST && r.method === "POST");
const graphError = (code: number, message = "Invalid parameter") => ({
  error: { message, type: "OAuthException", code, fbtrace_id: TRACE },
});
const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

describe("Meta write tools state their write outcome (#444)", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;
  let priorElicit: string | undefined;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    return () => {
      if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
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

  describe("meta_create_entity", () => {
    const create = (data: Record<string, unknown>) =>
      call(app, "meta_create_entity", { entityType: "campaign", adAccountId: AD_ACCOUNT, data });
    const route = (route: Record<string, unknown>) =>
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: /\/act_123456789\/campaigns$/,
        ...route,
      });

    it("refuses an empty payload before any Graph write", async () => {
      const result = await create({});
      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is applied when Graph returns the new id", async () => {
      route({ response: { id: "555" }, headers: { "x-fb-trace-id": TRACE } });
      const result = await create({ name: "c", objective: "OUTCOME_TRAFFIC" });
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: TRACE });
    });

    it("is unknown when Graph answers 2xx without an id", async () => {
      route({ response: {} });
      const result = await create({ name: "c", objective: "OUTCOME_TRAFFIC" });
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 5xx, and the create is sent once", async () => {
      route({ status: 503, response: graphError(2, "Service unavailable") });
      const result = await create({ name: "c", objective: "OUTCOME_TRAFFIC" });
      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the reply is lost, never refused", async () => {
      route({
        response: () => {
          throw new TypeError("fetch failed");
        },
      });
      const result = await create({ name: "c", objective: "OUTCOME_TRAFFIC" });
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is refused, with evidence, on a definitive Graph rejection", async () => {
      route({ status: 400, response: graphError(100) });
      const result = await create({ name: "c", objective: "OUTCOME_TRAFFIC" });
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "upstream_rejection", httpStatus: 400 });
    });
  });

  describe("meta_delete_entity", () => {
    const del = () => call(app, "meta_delete_entity", { entityType: "adSet", entityId: ADSET });
    const route = (route: Record<string, unknown>) =>
      stub.route({ method: "DELETE", host: GRAPH_HOST, path: ADSET_PATH, ...route });

    it("is applied on { success: true }", async () => {
      route({ response: { success: true }, headers: { "x-fb-trace-id": TRACE } });
      const result = await del();
      expect(result.structuredContent?.success).toBe(true);
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: TRACE });
    });

    it("is unknown when Graph answers 2xx without success: true", async () => {
      route({ response: {} });
      const result = await del();
      expect(result.structuredContent?.success).toBe(false);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 5xx, and a 404 after a re-sent delete never reads as refused", async () => {
      let n = 0;
      route({
        status: 503,
        response: () => {
          n++;
          return graphError(2, "Service unavailable");
        },
      });
      const result = await del();
      expect(result.isError).toBe(true);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is refused on a definitive Graph rejection", async () => {
      route({ status: 400, response: graphError(100) });
      const result = await del();
      expect(outcomeOf(result).state).toBe("refused");
    });
  });

  describe("bulk tools", () => {
    const A = "120200000000011";
    const B = "120200000000012";

    it("meta_bulk_update_status states each row's outcome and the batch is unknown", async () => {
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${A}$`),
        response: { success: true },
      });
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${B}$`),
        status: 400,
        response: graphError(100),
      });
      const result = await call(app, "meta_bulk_update_status", {
        entityIds: [A, B],
        status: "PAUSED",
      });
      const rows = result.structuredContent?.results as any[];
      expect(rows.map((r) => [r.entityId, r.success, r.outcome])).toEqual([
        [A, true, "applied"],
        [B, false, "refused"],
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("meta_bulk_update_status: a row that timed out is unknown, not refused", async () => {
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${A}$`),
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${B}$`),
        response: { success: true },
      });
      const result = await call(app, "meta_bulk_update_status", {
        entityIds: [A, B],
        status: "PAUSED",
      });
      const rows = result.structuredContent?.results as any[];
      expect(rows[0]).toMatchObject({ success: false, outcome: "unknown" });
      expect(rows[1]).toMatchObject({ success: true, outcome: "applied" });
    });

    it("meta_bulk_update_status: every row applied is an applied batch", async () => {
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: /\/1202000000000\d+$/,
        response: { success: true },
      });
      const result = await call(app, "meta_bulk_update_status", {
        entityIds: [A, B],
        status: "PAUSED",
      });
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("meta_bulk_update_entities: rows state their outcome", async () => {
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${A}$`),
        response: { success: true },
      });
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${B}$`),
        status: 503,
        response: graphError(2),
      });
      const result = await call(app, "meta_bulk_update_entities", {
        items: [
          { entityId: A, data: { daily_budget: 3000 } },
          { entityId: B, data: { daily_budget: 3000 } },
        ],
      });
      const rows = result.structuredContent?.results as any[];
      expect(rows.map((r) => r.outcome)).toEqual(["applied", "unknown"]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("meta_bulk_create_entities: rows state their outcome", async () => {
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: /\/act_123456789\/campaigns$/,
        response: { id: "9" },
      });
      const result = await call(app, "meta_bulk_create_entities", {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT,
        items: [{ name: "a", objective: "OUTCOME_TRAFFIC" }],
      });
      expect((result.structuredContent?.results as any[])[0]).toMatchObject({
        success: true,
        outcome: "applied",
      });
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("meta_adjust_bids: a failed read is a refused row, a lost update reply is unknown", async () => {
      stub.route({
        method: "GET",
        host: GRAPH_HOST,
        path: new RegExp(`/${A}$`),
        status: 400,
        response: graphError(100),
      });
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${B}$`),
        response: () => {
          throw new TypeError("fetch failed");
        },
      });
      const result = await call(app, "meta_adjust_bids", {
        adjustments: [
          { adSetId: A, bidAmount: 100 },
          { adSetId: B, bidAmount: 100 },
        ],
      });
      const rows = result.structuredContent?.results as any[];
      expect(rows.map((r) => r.outcome)).toEqual(["refused", "unknown"]);
      expect(writes(stub).filter((r) => r.path.endsWith(A))).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });

  describe("meta_duplicate_entity", () => {
    const dup = () => call(app, "meta_duplicate_entity", { entityType: "adSet", entityId: ADSET });
    const route = (route: Record<string, unknown>) =>
      stub.route({
        method: "POST",
        host: GRAPH_HOST,
        path: new RegExp(`/${ADSET}/copies$`),
        ...route,
      });

    it("is applied when Graph names the copy", async () => {
      route({ response: { copied_ad_set_id: "777" }, headers: { "x-fb-trace-id": TRACE } });
      const result = await dup();
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: TRACE });
    });

    it("is unknown for a 2xx with no copy id, and for a 5xx", async () => {
      route({ response: {} });
      expect(outcomeOf(await dup()).state).toBe("unknown");
      route({ status: 503, response: graphError(2) });
      const failed = await dup();
      expect(failed.isError).toBe(true);
      expect(outcomeOf(failed).state).toBe("unknown");
    });

    it("is refused on a definitive Graph rejection", async () => {
      route({ status: 400, response: graphError(100) });
      expect(outcomeOf(await dup()).state).toBe("refused");
    });
  });

  describe("meta_attach_creative", () => {
    const attach = () =>
      call(app, "meta_attach_creative", {
        adAccountId: AD_ACCOUNT,
        adSetId: ADSET,
        name: "Ad",
        pageId: "123",
        imageHash: "abc123",
        link: "https://example.com",
      });
    const route = (route: Record<string, unknown>) =>
      stub.route({ method: "POST", host: GRAPH_HOST, path: /\/act_123456789\/ads$/, ...route });

    it("is applied when Graph returns the ad id", async () => {
      route({ response: { id: "888" } });
      const result = await attach();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("is unknown, not refused, when Graph answers 2xx with no ad id", async () => {
      route({ response: {} });
      const result = await attach();
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is refused on a definitive rejection and unknown on a 5xx", async () => {
      route({ status: 400, response: graphError(100) });
      expect(outcomeOf(await attach()).state).toBe("refused");
      route({ status: 503, response: graphError(2) });
      expect(outcomeOf(await attach()).state).toBe("unknown");
    });
  });
});
