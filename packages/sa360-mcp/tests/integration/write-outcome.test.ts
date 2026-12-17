// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Every SA360 write tool states what its write did (#422, #444): applied,
 * refused with evidence, or unknown. Driven through the real HTTP transport, the
 * real header auth strategy (the real refresh-token adapter), the real session
 * services and the real v2 client; only `fetch` is replaced, by a recorder that
 * stands in for www.googleapis.com/doubleclicksearch/v2 (tests/helpers/wire.ts),
 * so each test sees both the answer the client gets and how many requests left
 * the process.
 *
 * basis: an SA360 conversion write is `POST` (insert) or `PUT` (update)
 * `/doubleclicksearch/v2/conversion` with a `doubleclicksearch#conversionList`
 * body, answered with the echoed `conversion` rows; a report is `POST
 * /doubleclicksearch/v2/reports` answered `{ id }` (conversion-service.ts,
 * reporting-service.ts, packages/sa360-mcp/docs/write-outcome.md). There is no
 * grounded definitive-rejection set, so no upstream 4xx is ever `refused`.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import { installFetchStub, type FetchStub, type WireRequest } from "../helpers/wire.js";

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "sa360-mcp-test",
  port: 3010,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "sa360-headers",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "sa360-mcp-test",
  sa360ApiBaseUrl: "https://searchads360.googleapis.com/v0",
  sa360V2ApiBaseUrl: "https://www.googleapis.com/doubleclicksearch/v2",
  sa360RateLimitPerMinute: 100,
};

let id = 0;

/** The JSON-RPC response in a body that may be framed as SSE events. */
function rpc(text: string): any {
  const messages = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d.startsWith("{"))
    .map((d) => JSON.parse(d));
  return messages.find((m) => "result" in m || "error" in m) ?? JSON.parse(text);
}

async function call(app: any, name: string, args: Record<string, unknown>) {
  const response = await app.request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      "x-sa360-client-id": "client-id",
      "x-sa360-client-secret": "client-secret",
      "x-sa360-refresh-token": "refresh-token",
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
  };
}

const V2_CONVERSION = "/doubleclicksearch/v2/conversion";
const V2_REPORTS = "/doubleclicksearch/v2/reports";

/** Writes that left the process: requests to a v2 write endpoint. */
const writes = (stub: FetchStub, path: string): WireRequest[] =>
  stub.requests.filter((r) => r.path === path && r.method !== "GET");

const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

/** Google's own error format. */
const googleError = (code: number, message = "Invalid value", reason = "invalid") => ({
  error: { code, message, errors: [{ domain: "global", reason, message }] },
});

const row = (conversionId: string, extra: Record<string, unknown> = {}) => ({
  clickId: `click-${conversionId}`,
  conversionId,
  conversionTimestamp: "1700000000000",
  segmentationType: "FLOODLIGHT",
  segmentationId: "11111",
  ...extra,
});

const echo = (...rows: Array<Record<string, unknown>>) => ({
  kind: "doubleclicksearch#conversionList",
  conversion: rows,
});

describe("SA360 write tools state their write outcome (#444)", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;

  beforeAll(() => {
    const prior = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    return () => {
      if (prior === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
      else process.env.MCP_ELICIT_DESTRUCTIVE = prior;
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

  describe("the declaration", () => {
    it.each(["sa360_insert_conversions", "sa360_update_conversions", "sa360_submit_report"])(
      "%s declares writeOutcomeVersion 1 and lists writeOutcome",
      (name) => {
        const tool = allTools.find((t: any) => t.name === name) as any;
        expect(tool.annotations.cesteral.writeOutcomeVersion).toBe(1);
        expect(Object.keys(tool.outputSchema.shape)).toContain("writeOutcome");
        expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
      }
    );
  });

  describe.each([
    { tool: "sa360_insert_conversions", method: "POST" },
    { tool: "sa360_update_conversions", method: "PUT" },
  ])("$tool (a $method of the v2 conversion list)", ({ tool, method }) => {
    const args = (extra: Record<string, unknown> = {}) => ({
      agencyId: "111",
      advertiserId: "222",
      conversions: [row("order-1"), row("order-2")],
      ...extra,
    });
    const route = (r: Record<string, unknown>) => stub.route({ method, path: V2_CONVERSION, ...r });
    const sent = () => writes(stub, V2_CONVERSION);

    it("is applied when SA360 echoes every row, and sends the list once", async () => {
      route({ response: echo(row("order-1"), row("order-2")) });

      const result = await call(app, tool, args());

      expect(result.isError).toBeFalsy();
      expect(sent()).toHaveLength(1);
      expect(sent()[0].method).toBe(method);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("applied");
      expect(outcome.evidence).toBeUndefined();
    });

    it("refuses duplicate conversion ids before any SA360 write, with evidence", async () => {
      const result = await call(app, tool, args({ conversions: [row("order-1"), row("order-1")] }));

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
      expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
    });

    it("refuses a missing required argument before any write (the SDK's input validation)", async () => {
      const { advertiserId: _omit, ...withoutAdvertiser } = args();
      const result = await call(app, tool, withoutAdvertiser);

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("states no outcome on a dry run, and sends nothing", async () => {
      const result = await call(app, tool, args({ dry_run: true }));

      expect(result.isError).toBeFalsy();
      expect(sent()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
      expect(result.structuredContent?.dryRun).toBeDefined();
    });

    it("is unknown, with no refusal claimed, when the request times out", async () => {
      route({
        response: () => {
          throw new DOMException("The operation was aborted", "AbortError");
        },
      });

      const result = await call(app, tool, args());

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(1); // a timeout is never re-sent
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when SA360 applies the write and the reply is lost", async () => {
      let applied = 0;
      route({
        response: () => {
          applied++; // SA360 processed the write...
          throw new TypeError("fetch failed"); // ...and the connection dropped.
        },
      });

      const result = await call(app, tool, args());

      expect(applied).toBe(1);
      expect(sent()).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 4xx in Google's own error format (no grounded definitive set)", async () => {
      route({ status: 400, response: googleError(400) });

      const result = await call(app, tool, args());

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown for a 4xx that is not Google's format (a proxy's plain-text 400)", async () => {
      route({
        status: 400,
        rawBody: "Bad Request: upstream proxy refused the request",
        contentType: "text/plain",
      });

      const result = await call(app, tool, args());

      expect(sent()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 5xx", async () => {
      route({
        status: 503,
        response: googleError(503, "Backend Error", "backendError"),
        // A PUT is re-sent after a 5xx: no backoff, so the test stays fast.
        headers: { "retry-after": "0" },
      });

      const result = await call(app, tool, args());

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for an unreadable 200 body", async () => {
      route({ status: 200, rawBody: "<html>not json</html>", contentType: "text/html" });

      const result = await call(app, tool, args());

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 200 that carries no conversion list", async () => {
      route({ response: {} });

      const result = await call(app, tool, args());

      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("unknown");
      // The counts and the effect claim no more than the answer confirms.
      const sc = result.structuredContent as Record<string, any>;
      expect(sc.insertedCount ?? sc.updatedCount).toBe(0);
      expect(sc.failedCount).toBe(2);
      expect(sc.effect).toBeUndefined();
    });

    it("is unknown for a 200 that echoes fewer rows than were sent", async () => {
      route({ response: echo(row("order-1")) });

      const result = await call(app, tool, args());

      expect(outcomeOf(result).state).toBe("unknown");
      const sc = result.structuredContent as Record<string, any>;
      expect(sc.insertedCount ?? sc.updatedCount).toBe(1);
      expect(sc.failedCount).toBe(1);
      expect(sc.effect?.summary).toMatchObject({ succeeded_count: 1, failed_count: 1 });
    });

    it("is unknown, never applied, when one echoed row carries an error (a mixed batch)", async () => {
      route({
        response: echo(row("order-1"), row("order-2", { errors: [{ message: "bad click" }] })),
      });

      const result = await call(app, tool, args());

      expect(result.isError).toBeFalsy();
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when every echoed row is rejected (not a refusal: a 2xx is no evidence)", async () => {
      route({
        response: echo(
          row("order-1", { status: "FAILURE" }),
          row("order-2", { status: "FAILURE" })
        ),
      });

      const result = await call(app, tool, args());

      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("never re-sends after an ambiguous answer: a 502 is sent once", async () => {
      let answers = 0;
      route({
        status: () => (++answers === 1 ? 502 : 400),
        response: googleError(400),
        headers: { "retry-after": "0" },
      });

      const result = await call(app, tool, args());

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
      if (method === "POST") {
        // A second POST would get a 400 that must never stand in for the 502.
        expect(sent()).toHaveLength(1);
      } else {
        // A PUT is re-sent by the shared guard; the helper then marks the 400 unknown.
        expect(sent().length).toBeGreaterThanOrEqual(1);
      }
    });

    it("is unknown when a re-sent request meets a definitive-looking 4xx after an earlier 5xx", async () => {
      let answers = 0;
      route({
        status: () => (++answers === 1 ? 503 : 409),
        response: googleError(409, "Conflict", "conflict"),
        headers: { "retry-after": "0" },
      });

      const result = await call(app, tool, args());

      expect(outcomeOf(result).state).toBe("unknown");
      expect(outcomeOf(result).evidence).toBeUndefined();
    });

    it("re-sends a PUT but never a POST after a 429 that is not shown to be the platform's own throttle", async () => {
      let answers = 0;
      route({
        status: () => (++answers === 1 ? 429 : 200),
        response: (): unknown =>
          answers === 1
            ? googleError(429, "Rate limit exceeded", "rateLimitExceeded")
            : echo(row("order-1"), row("order-2")),
        headers: { "retry-after": "0" },
      });

      const result = await call(app, tool, args());

      if (method === "POST") {
        expect(sent()).toHaveLength(1);
        expect(outcomeOf(result).state).toBe("unknown");
      } else {
        expect(sent()).toHaveLength(2);
        expect(outcomeOf(result).state).toBe("applied");
      }
    });
  });

  describe("sa360_submit_report (a POST of a report request)", () => {
    const args = (extra: Record<string, unknown> = {}) => ({
      agencyId: "111",
      advertiserId: "222",
      reportType: "campaign",
      columns: [{ columnName: "impressions" }],
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      ...extra,
    });
    const route = (r: Record<string, unknown>) =>
      stub.route({ method: "POST", path: V2_REPORTS, ...r });
    const sent = () => writes(stub, V2_REPORTS);

    it("is applied, carrying the report id, when SA360 answers { id }", async () => {
      route({ response: { id: "AAAnC2tqVb8" } });

      const result = await call(app, "sa360_submit_report", args());

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.reportId).toBe("AAAnC2tqVb8");
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("applied");
      expect(outcome.operationId).toBe("AAAnC2tqVb8");
    });

    it("refuses before any SA360 request when the checks fail (a missing argument)", async () => {
      const { reportType: _omit, ...withoutType } = args();
      const result = await call(app, "sa360_submit_report", withoutType);

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("states no outcome on a dry run, and sends nothing", async () => {
      const result = await call(app, "sa360_submit_report", args({ dry_run: true }));

      expect(sent()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });

    it("is unknown when the request times out, sent once", async () => {
      route({
        response: () => {
          throw new DOMException("The operation was aborted", "AbortError");
        },
      });

      const result = await call(app, "sa360_submit_report", args());

      expect(result.isError).toBe(true);
      expect(sent()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when SA360 accepts the report and the reply is lost", async () => {
      let accepted = 0;
      route({
        response: () => {
          accepted++;
          throw new TypeError("fetch failed");
        },
      });

      const result = await call(app, "sa360_submit_report", args());

      expect(accepted).toBe(1);
      expect(sent()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 4xx in Google's format and for a proxy's plain-text 4xx", async () => {
      route({ status: 400, response: googleError(400) });
      const googleFormat = await call(app, "sa360_submit_report", args());
      expect(outcomeOf(googleFormat).state).toBe("unknown");
      expect(outcomeOf(googleFormat).evidence).toBeUndefined();

      route({ status: 403, rawBody: "Forbidden by proxy", contentType: "text/plain" });
      const proxy = await call(app, "sa360_submit_report", args());
      expect(outcomeOf(proxy).state).toBe("unknown");
    });

    it("never re-sends a POST after a 5xx", async () => {
      let answers = 0;
      route({
        status: () => (++answers === 1 ? 502 : 400),
        response: googleError(400),
      });

      const result = await call(app, "sa360_submit_report", args());

      expect(sent()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for an unreadable 200 body", async () => {
      route({ status: 200, rawBody: "not json", contentType: "text/plain" });

      const result = await call(app, "sa360_submit_report", args());

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 200 without a report id, and reports no id or effect", async () => {
      route({ response: {} });

      const result = await call(app, "sa360_submit_report", args());

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.reportId).toBeUndefined();
      expect(result.structuredContent?.effect).toBeUndefined();
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });
});
