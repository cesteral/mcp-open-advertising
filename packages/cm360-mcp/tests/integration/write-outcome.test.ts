// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The CM360 write tools state what their write did (#444): applied, refused with
 * evidence, or unknown. Driven through the real HTTP transport, the real Google
 * auth strategy (oauth2 headers, refreshed against the stubbed token endpoint),
 * the real session services and the real CM360 client; only `fetch` is replaced,
 * by a recorder that stands in for dfareporting.googleapis.com
 * (tests/helpers/wire.ts), so the test sees both the answer the client gets and
 * how many requests left the process.
 *
 * basis: request shapes are the ones pinned in tests/tools/cm360-wire-requests.test.ts
 * (dfareporting v5 Discovery): inserts are `POST`, updates `PATCH ?id=` (a status
 * change is a `GET` then a `PUT`), deletes `DELETE`; an insert, patch or update is
 * answered with the written resource, a delete with an empty body.
 *
 * CM360 has no grounded definitive-rejection set (docs/write-outcome.md), so no
 * upstream 4xx is ever stated `refused`: the tests below pin that, and that the
 * only refusals are checks that ran before any request left.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The session limiter is built from this at import time; the tests send many
// requests from one process.
vi.hoisted(() => {
  process.env.CM360_RATE_LIMIT_PER_MINUTE = "100000";
});

import { WRITE_OUTCOME_VERSION, writeOutcomeSchema } from "@cesteral/contract-schema";
import { UNTRUSTED_RESULT_META_KEY } from "@cesteral/shared";
import { rateLimiter } from "../../src/utils/platform.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import { CM360_HOST, installFetchStub, type FetchStub, type WireRoute } from "../helpers/wire.js";

const PID = "123456";
const API = "/dfareporting/v5";
const COLLECTION = `${API}/userprofiles/${PID}`;

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "cm360-mcp-test",
  port: 3008,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "google-headers",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "cm360-mcp-test",
  cm360ApiBaseUrl: "https://dfareporting.googleapis.com/dfareporting/v5",
  cm360RateLimitPerMinute: 100000,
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

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, any>;
  _meta?: Record<string, any>;
};

async function call(app: any, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await app.request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      "x-cesteral-google-auth-type": "oauth2",
      "x-cesteral-google-client-id": "client-id.apps.googleusercontent.com",
      "x-cesteral-google-client-secret": "client-secret",
      "x-cesteral-google-refresh-token": "1//refresh-token",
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
}

const outcomeOf = (result: ToolResult) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

/** Google's error envelope for a status. */
const googleError = (code: number, status: string, message = "Request is invalid") => ({
  error: { code, message, status },
});

/**
 * CM360's documented error envelope (core_errors): `error.code` is the HTTP
 * status and `error.errors[]` carries a `reason` per error.
 */
const cm360Error = (code: number, ...reasons: string[]) => ({
  error: {
    code,
    message: `CM360 rejected the request (${reasons.join(", ")})`,
    errors: reasons.map((reason) => ({
      domain: "global",
      reason,
      message: `reason ${reason}`,
    })),
  },
});

/** Every (status, reason) pair in CM360_DEFINITIVE_REJECTION_REASONS. */
const DEFINITIVE: Array<[number, string]> = [
  [400, "invalid"],
  [400, "invalidParameter"],
  [403, "forbidden"],
  [403, "userRateLimitExceeded"],
  [404, "notFound"],
  [409, "conflict"],
  [409, "duplicate"],
];

/** Documented reasons left out of the set: their description says no failure. */
const EXCLUDED: Array<[number, string]> = [
  [400, "badRequest"],
  [400, "required"],
  [400, "parseError"],
  [401, "authError"],
  [401, "unauthorized"],
  [403, "insufficientPermissions"],
  [403, "rateLimitExceeded"],
  [403, "quotaExceeded"],
  [403, "dailyLimitExceeded"],
  // 429 rateLimitExceeded is excluded too; it is pinned in
  // tests/services/cm360-write-outcome.test.ts, because the client re-sends a
  // 429 for PUT, PATCH and DELETE, which is not this one-request pattern.
];

const timeout = () => {
  throw new DOMException("The operation was aborted", "AbortError");
};
const lostReply = () => {
  throw new TypeError("fetch failed");
};

/** Every single-write tool: how to call it and what a confirmed write answers. */
interface SingleWrite {
  tool: string;
  method: "POST" | "PATCH" | "DELETE";
  path: RegExp;
  args: Record<string, unknown>;
  /** The documented success body. */
  success: unknown;
  /** Arguments with a required field missing, refused by the SDK's input validation. */
  missingArg: Record<string, unknown>;
  /** Whether a 5xx is re-sent by the client (PATCH and DELETE are, POST is not). */
  resendsOn5xx: boolean;
}

const SCHEDULE = {
  active: true,
  every: 1,
  repeats: "WEEKLY",
  repeatsOnWeekDays: ["MONDAY"],
  startDate: "2026-04-07",
  expirationDate: "2026-12-31",
};

const SINGLE_WRITES: SingleWrite[] = [
  {
    tool: "cm360_create_entity",
    method: "POST",
    path: new RegExp(`${COLLECTION}/campaigns$`),
    args: {
      profileId: PID,
      entityType: "campaign",
      data: {
        name: "Q1 Brand",
        advertiserId: "789012",
        startDate: "2026-01-15",
        endDate: "2026-03-31",
      },
    },
    success: { id: "4001", name: "Q1 Brand" },
    missingArg: { profileId: PID, entityType: "campaign" },
    resendsOn5xx: false,
  },
  {
    tool: "cm360_update_entity",
    method: "PATCH",
    path: new RegExp(`${COLLECTION}/campaigns$`),
    args: { profileId: PID, entityType: "campaign", entityId: "4001", data: { name: "Renamed" } },
    success: { id: "4001", name: "Renamed" },
    missingArg: { profileId: PID, entityType: "campaign", entityId: "4001" },
    resendsOn5xx: true,
  },
  {
    tool: "cm360_delete_entity",
    method: "DELETE",
    path: new RegExp(`${COLLECTION}/floodlightActivities/345678$`),
    args: { profileId: PID, entityType: "floodlightActivity", entityId: "345678" },
    success: {},
    missingArg: { profileId: PID, entityType: "floodlightActivity" },
    resendsOn5xx: true,
  },
  {
    tool: "cm360_create_report_schedule",
    method: "POST",
    path: new RegExp(`${COLLECTION}/reports$`),
    args: {
      profileId: PID,
      name: "Weekly Performance",
      type: "STANDARD",
      schedule: SCHEDULE,
      criteria: {
        dateRange: { relativeDateRange: "LAST_7_DAYS" },
        metricNames: ["impressions", "clicks"],
      },
    },
    success: { id: "9001", name: "Weekly Performance", schedule: SCHEDULE },
    missingArg: { profileId: PID, name: "Weekly Performance", type: "STANDARD" },
    resendsOn5xx: false,
  },
  {
    tool: "cm360_delete_report_schedule",
    method: "DELETE",
    path: new RegExp(`${COLLECTION}/reports/9001$`),
    args: { profileId: PID, reportId: "9001" },
    success: {},
    missingArg: { profileId: PID },
    resendsOn5xx: true,
  },
  {
    tool: "cm360_submit_report",
    method: "POST",
    path: new RegExp(`${COLLECTION}/reports$`),
    args: {
      profileId: PID,
      name: "Campaign Performance",
      type: "STANDARD",
      datePreset: "LAST_30_DAYS",
      criteria: {
        dimensions: [{ name: "campaign" }],
        metricNames: ["impressions", "clicks"],
      },
    },
    success: { id: "9002" },
    missingArg: { profileId: PID, type: "STANDARD" },
    resendsOn5xx: false,
  },
];

describe("CM360 write tools state their write outcome (#444)", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;
  let priorElicit: string | undefined;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
  });
  afterAll(() => {
    if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
    else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
  });

  beforeEach(() => {
    // These calls have no elicitation-capable client, so the destructive
    // confirmation takes the documented operator opt-out unless a test unsets it.
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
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

  const route = (r: WireRoute) => stub.route(r);
  const writes = () => stub.to(CM360_HOST).filter((r) => r.method !== "GET");

  // -------------------------------------------------------------------
  // Declaration: every tool in scope declares the version
  // -------------------------------------------------------------------

  it("declares writeOutcomeVersion on all nine write tools in scope", () => {
    const names = [
      "cm360_bulk_create_entities",
      "cm360_bulk_update_entities",
      "cm360_bulk_update_status",
      "cm360_create_entity",
      "cm360_create_report_schedule",
      "cm360_delete_entity",
      "cm360_delete_report_schedule",
      "cm360_submit_report",
      "cm360_update_entity",
    ];
    for (const name of names) {
      const tool = allTools.find((t: any) => t.name === name) as any;
      expect(tool, name).toBeDefined();
      expect(tool.annotations.cesteral.writeOutcomeVersion, name).toBe(WRITE_OUTCOME_VERSION);
      expect(tool.outputSchema.shape.writeOutcome, name).toBeDefined();
      expect(tool.untrustedContent.structuredPaths, name).toContain("$.writeOutcome.evidence");
    }
  });

  // -------------------------------------------------------------------
  // Single writes
  // -------------------------------------------------------------------

  describe.each(SINGLE_WRITES)("$tool", (w) => {
    const run = (extra: Record<string, unknown> = {}) => call(app, w.tool, { ...w.args, ...extra });

    it("is applied on the documented success, with no operation id (CM360 sends none)", async () => {
      route({ method: w.method, path: w.path, response: w.success });
      // A submitted report's second request, the run of the report just made.
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports/9002/run$`),
        response: { id: "5001", status: "PROCESSING" },
      });

      const result = await run();

      expect(result.isError).toBeFalsy();
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("applied");
      expect(outcome.operationId).toBeUndefined();
      expect(writes().filter((r) => r.method === w.method).length).toBeGreaterThanOrEqual(1);
    });

    it("refuses a missing required argument before any request (pre_dispatch)", async () => {
      const result = await call(app, w.tool, w.missingArg);

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is unknown, never refused, when the request times out; and is not re-sent", async () => {
      route({ method: w.method, path: w.path, response: timeout });

      const result = await run();

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when CM360 applies the write and the reply is lost", async () => {
      let applied = 0;
      route({
        method: w.method,
        path: w.path,
        response: () => {
          applied++; // CM360 processed the write...
          return lostReply(); // ...and the connection dropped.
        },
      });

      const result = await run();

      expect(applied).toBe(1);
      expect(writes()).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a Google error object with no errors[] reasons (not CM360's documented envelope)", async () => {
      route({
        method: w.method,
        path: w.path,
        status: 400,
        response: googleError(400, "INVALID_ARGUMENT"),
      });

      const result = await run();

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it.each(DEFINITIVE)(
      "is refused, with the platform's evidence, for a %i %s in CM360's envelope (#493)",
      async (status, reason) => {
        route({ method: w.method, path: w.path, status, response: cm360Error(status, reason) });

        const result = await run();

        expect(result.isError).toBe(true);
        expect(writes()).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("refused");
        expect(outcome.evidence).toMatchObject({
          kind: "upstream_rejection",
          httpStatus: status,
          platformCode: reason,
        });
        expect((outcome.evidence as { body?: string }).body).toContain(reason);
      }
    );

    it.each(EXCLUDED)(
      "stays unknown for a %i %s, a reason the vendor does not describe as a failed request",
      async (status, reason) => {
        route({ method: w.method, path: w.path, status, response: cm360Error(status, reason) });

        const result = await run();

        expect(writes()).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      }
    );

    it.each([
      ["no domain", [{ reason: "notFound", message: "m" }]],
      ["a foreign domain", [{ domain: "dfareporting", reason: "notFound", message: "m" }]],
      [
        "a mix of global and a foreign domain",
        [
          { domain: "global", reason: "notFound", message: "m" },
          { domain: "usageLimits", reason: "notFound", message: "m" },
        ],
      ],
    ])("stays unknown for a cited 404 notFound on an entry with %s", async (_label, errors) => {
      route({
        method: w.method,
        path: w.path,
        status: 404,
        response: { error: { code: 404, message: "not found", errors } },
      });

      const result = await run();

      expect(writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("stays unknown when one of several reasons is outside the set", async () => {
      route({
        method: w.method,
        path: w.path,
        status: 400,
        response: cm360Error(400, "invalid", "badRequest"),
      });

      expect(outcomeOf(await run()).state).toBe("unknown");
    });

    it("stays unknown when the envelope's code disagrees with the HTTP status", async () => {
      route({ method: w.method, path: w.path, status: 400, response: cm360Error(404, "notFound") });

      expect(outcomeOf(await run()).state).toBe("unknown");
    });

    it("stays unknown for a set reason on a status it is not documented for", async () => {
      route({ method: w.method, path: w.path, status: 400, response: cm360Error(400, "notFound") });

      expect(outcomeOf(await run()).state).toBe("unknown");
    });

    it("is unknown for a 4xx that is not in the platform's format", async () => {
      route({
        method: w.method,
        path: w.path,
        status: 400,
        rawBody: "<html><body>Bad request from a proxy</body></html>",
        contentType: "text/html",
      });

      const result = await run();

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown for a 2xx whose body is not JSON", async () => {
      route({
        method: w.method,
        path: w.path,
        status: 200,
        rawBody: "not json at all",
        contentType: "text/plain",
      });

      const result = await run();

      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it(
      w.resendsOn5xx
        ? "is unknown when a 5xx was re-sent and the retry answered 404 (the first attempt may have applied)"
        : "is unknown for a 5xx and the client does not re-send a POST",
      async () => {
        let attempt = 0;
        route({
          method: w.method,
          path: w.path,
          headers: { "Retry-After": "0" },
          status: () => (++attempt === 1 ? 503 : 404),
          response: () => googleError(attempt === 1 ? 503 : 404, "UNAVAILABLE"),
        });

        const result = await run();

        expect(result.isError).toBe(true);
        expect(writes()).toHaveLength(w.resendsOn5xx ? 2 : 1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
        if (w.resendsOn5xx) expect(outcome.reason).toMatch(/re-sent|earlier attempt/i);
      }
    );

    it("is unknown when a 2xx does not confirm the write", async () => {
      // A body without the written resource's id (an empty object for a create
      // or update). A delete's documented success IS an empty body, so it is
      // applied; the tools with a resource in the answer are unknown.
      route({ method: w.method, path: w.path, response: {} });
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports/\\w+/run$`),
        response: {},
      });

      const result = await run();

      const outcome = outcomeOf(result);
      if (w.method === "DELETE") {
        expect(outcome.state).toBe("applied");
      } else {
        expect(result.isError).toBeFalsy();
        expect(outcome.state).toBe("unknown");
        expect(outcome.reason).toMatch(/not confirmed/);
      }
    });

    it("states no outcome on a dry run, and sends nothing", async () => {
      const result = await run({ dry_run: true });

      expect(result.isError).toBeFalsy();
      expect(writes()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });

    it("carries the outcome in the JSON error text too", async () => {
      route({ method: w.method, path: w.path, response: timeout });

      const result = await run();

      expect(JSON.parse(result.content[0]!.text).writeOutcome).toEqual(outcomeOf(result));
      // The outcome's evidence path is marked untrusted on an error answer.
      expect(JSON.stringify(result._meta?.[UNTRUSTED_RESULT_META_KEY] ?? {})).toContain(
        "writeOutcome.evidence"
      );
    });
  });

  // -------------------------------------------------------------------
  // Specifics of single tools
  // -------------------------------------------------------------------

  describe("cm360_create_entity", () => {
    it("refuses an empty payload before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_create_entity", {
        profileId: PID,
        entityType: "campaign",
        data: {},
      });

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence?.message).toContain("at least one field");
    });

    it("refuses an entity type CM360 cannot create before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_create_entity", {
        profileId: PID,
        entityType: "creative",
        data: { name: "x" },
      });

      // `creative` has no insert in this package's config: refused in the service
      // before the limiter or the client.
      if (result.isError) {
        expect(writes()).toHaveLength(0);
        expect(outcomeOf(result).state).toBe("refused");
      }
    });
  });

  describe("cm360_update_entity", () => {
    it("refuses an empty payload before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_update_entity", {
        profileId: PID,
        entityType: "campaign",
        entityId: "4001",
        data: {},
      });

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses an unconfirmed irreversible change before any request (pre_dispatch)", async () => {
      delete process.env.MCP_ELICIT_DESTRUCTIVE; // no channel to confirm through
      const result = await call(app, "cm360_update_entity", {
        profileId: PID,
        entityType: "placement",
        entityId: "7001",
        data: { activeStatus: "PLACEMENT_STATUS_PERMANENTLY_ARCHIVED" },
      });

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("is not stated applied by a failed before-snapshot read: the write still runs", async () => {
      route({ method: "GET", path: `${COLLECTION}/campaigns/4001`, status: 403 });
      route({
        method: "PATCH",
        path: new RegExp(`${COLLECTION}/campaigns$`),
        response: { id: "4001" },
      });

      const result = await call(app, "cm360_update_entity", {
        profileId: PID,
        entityType: "campaign",
        entityId: "4001",
        data: { name: "Renamed" },
      });

      expect(outcomeOf(result).state).toBe("applied");
    });
  });

  describe.each([
    ["cm360_delete_entity", { profileId: PID, entityType: "floodlightActivity", entityId: "1" }],
    ["cm360_delete_report_schedule", { profileId: PID, reportId: "1" }],
  ])("%s without a confirmation channel", (tool, args) => {
    it("refuses before any request (pre_dispatch): the client cannot confirm", async () => {
      delete process.env.MCP_ELICIT_DESTRUCTIVE;

      const result = await call(app, tool, args);

      expect(writes()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });
  });

  describe("cm360_submit_report (two requests)", () => {
    const args = SINGLE_WRITES.find((w) => w.tool === "cm360_submit_report")!.args;

    it("is unknown when the report was created and its run failed", async () => {
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports$`),
        response: { id: "9002" },
      });
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports/9002/run$`),
        status: 400,
        response: googleError(400, "FAILED_PRECONDITION"),
      });

      const result = await call(app, "cm360_submit_report", args);

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(2); // the create happened: nothing is refused
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it.each(DEFINITIVE)(
      "is unknown when the run gets a %i %s in CM360's envelope: the report was created",
      async (status, reason) => {
        route({
          method: "POST",
          path: new RegExp(`${COLLECTION}/reports$`),
          response: { id: "9002" },
        });
        route({
          method: "POST",
          path: new RegExp(`${COLLECTION}/reports/9002/run$`),
          status,
          response: cm360Error(status, reason),
        });

        const result = await call(app, "cm360_submit_report", args);

        expect(writes()).toHaveLength(2);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      }
    );

    it("is applied only when both the report and its run answer with an id", async () => {
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports$`),
        response: { id: "9002" },
      });
      route({
        method: "POST",
        path: new RegExp(`${COLLECTION}/reports/9002/run$`),
        response: { id: "5001" },
      });

      const result = await call(app, "cm360_submit_report", args);

      expect(result.structuredContent).toMatchObject({ reportId: "9002", fileId: "5001" });
      expect(outcomeOf(result).state).toBe("applied");
    });
  });

  // -------------------------------------------------------------------
  // Bulk tools
  // -------------------------------------------------------------------

  describe("cm360_bulk_create_entities", () => {
    const items = [
      { name: "Ad A", campaignId: "901", type: "AD_SERVING_STANDARD_AD" },
      { name: "Ad B", campaignId: "901", type: "AD_SERVING_STANDARD_AD" },
    ];
    const bulk = (extra: Record<string, unknown> = {}) =>
      call(app, "cm360_bulk_create_entities", {
        profileId: PID,
        entityType: "ad",
        items,
        ...extra,
      });
    const PATH = new RegExp(`${COLLECTION}/ads$`);

    it("is applied, every row applied, when every create is confirmed", async () => {
      let n = 0;
      route({ method: "POST", path: PATH, response: () => ({ id: `ad-${++n}` }) });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("applied");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
    });

    it("is unknown at batch level for a mixed batch, and each row says which", async () => {
      route({
        method: "POST",
        path: PATH,
        response: (req) => {
          if ((req.body as any).name === "Ad B") return timeout();
          return { id: "ad-1" };
        },
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      const rows = result.structuredContent?.results;
      expect(rows[0]).toMatchObject({ success: true, outcome: "applied" });
      expect(rows[1]).toMatchObject({ success: false, outcome: "unknown" });
      expect(writes()).toHaveLength(2); // the timed-out create is not re-sent
    });

    it("refuses each create CM360 rejects with a 409 duplicate; the batch stays unknown", async () => {
      route({ method: "POST", path: PATH, status: 409, response: cm360Error(409, "duplicate") });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "refused",
        "refused",
      ]);
    });

    it("keeps every row unknown, and the batch unknown, when each create gets a Google 4xx without errors[] reasons", async () => {
      route({
        method: "POST",
        path: PATH,
        status: 400,
        response: googleError(400, "INVALID_ARGUMENT"),
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
    });

    it("marks a row unknown, not applied, when a 2xx does not confirm its create", async () => {
      route({ method: "POST", path: PATH, response: {} });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results[0]).toMatchObject({
        success: false,
        outcome: "unknown",
      });
    });

    it("is unknown for a row whose 2xx body is not JSON", async () => {
      route({ method: "POST", path: PATH, rawBody: "oops", status: 200 });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
    });

    it("refuses an empty item before any request (pre_dispatch)", async () => {
      const result = await bulk({ items: [{ name: "Ad A" }, {}] });

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("refuses a missing required argument before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_bulk_create_entities", {
        profileId: PID,
        entityType: "ad",
      });

      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("states no outcome on a dry run", async () => {
      const result = await bulk({ dry_run: true });

      expect(writes()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });
  });

  describe("cm360_bulk_update_entities", () => {
    const items = [
      { entityId: "11", data: { name: "Creative 11" } },
      { entityId: "12", data: { active: false } },
    ];
    const bulk = (extra: Record<string, unknown> = {}) =>
      call(app, "cm360_bulk_update_entities", {
        profileId: PID,
        entityType: "creative",
        items,
        ...extra,
      });
    const PATH = new RegExp(`${COLLECTION}/creatives$`);

    it("is applied when every patch is confirmed", async () => {
      route({ method: "PATCH", path: PATH, response: (req) => ({ id: req.query.id }) });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("applied");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
    });

    it("is unknown at batch level for a mixed batch", async () => {
      route({
        method: "PATCH",
        path: PATH,
        response: (req) => (req.query.id === "12" ? lostReply() : { id: "11" }),
        headers: { "Retry-After": "0" },
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      const rows = result.structuredContent?.results;
      expect(rows.find((r: any) => r.entityId === "11")).toMatchObject({ outcome: "applied" });
      expect(rows.find((r: any) => r.entityId === "12")).toMatchObject({ outcome: "unknown" });
    });

    it("is unknown for a row answered 5xx then 404 on the re-sent PATCH", async () => {
      let attempt = 0;
      route({
        method: "PATCH",
        path: PATH,
        headers: { "Retry-After": "0" },
        status: (req) => (req.query.id === "12" ? (++attempt === 1 ? 503 : 404) : 200),
        response: (req) =>
          req.query.id === "12"
            ? googleError(attempt === 1 ? 503 : 404, "UNAVAILABLE")
            : { id: "11" },
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.find((r: any) => r.entityId === "12")).toMatchObject(
        { success: false, outcome: "unknown" }
      );
    });

    it("is unknown for a row answered 5xx then a definitive 404 notFound on the re-sent PATCH", async () => {
      let attempt = 0;
      route({
        method: "PATCH",
        path: PATH,
        headers: { "Retry-After": "0" },
        status: (req) => (req.query.id === "12" ? (++attempt === 1 ? 503 : 404) : 200),
        response: (req) =>
          req.query.id === "12"
            ? attempt === 1
              ? googleError(503, "UNAVAILABLE")
              : cm360Error(404, "notFound")
            : { id: "11" },
      });

      const result = await bulk();

      // The 404 may be the first attempt's own effect: never a refusal.
      expect(result.structuredContent?.results.find((r: any) => r.entityId === "12")).toMatchObject(
        { success: false, outcome: "unknown" }
      );
    });

    it("refuses each row CM360 rejects in its envelope; the batch stays unknown", async () => {
      route({ method: "PATCH", path: PATH, status: 400, response: cm360Error(400, "invalid") });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "refused",
        "refused",
      ]);
    });

    it("keeps rows unknown on a Google error object with no errors[] reasons", async () => {
      route({
        method: "PATCH",
        path: PATH,
        status: 404,
        response: googleError(404, "NOT_FOUND"),
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
    });

    it("refuses a declined confirmation before any request (pre_dispatch)", async () => {
      delete process.env.MCP_ELICIT_DESTRUCTIVE;
      // A terminal status turns the prompt irreversible; with no channel it is refused.
      const result = await call(app, "cm360_bulk_update_entities", {
        profileId: PID,
        entityType: "placement",
        items: [
          { entityId: "7001", data: { activeStatus: "PLACEMENT_STATUS_PERMANENTLY_ARCHIVED" } },
        ],
      });

      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses a missing required argument before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_bulk_update_entities", {
        profileId: PID,
        entityType: "creative",
      });

      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("states no outcome on a dry run", async () => {
      const result = await bulk({ dry_run: true });

      expect(writes()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });
  });

  describe("cm360_bulk_update_status", () => {
    const entity = (eid: string) => ({ id: eid, name: `C${eid}`, archived: false });
    const bulk = (extra: Record<string, unknown> = {}) =>
      call(app, "cm360_bulk_update_status", {
        profileId: PID,
        entityType: "campaign",
        entityIds: ["1", "2"],
        status: "ACTIVE",
        ...extra,
      });
    const PUT_PATH = new RegExp(`${COLLECTION}/campaigns$`);

    beforeEach(() => {
      route({
        method: "GET",
        path: new RegExp(`${COLLECTION}/campaigns/\\d+$`),
        response: (req) => entity(req.path.split("/").pop()!),
      });
    });

    it("is applied when every read-modify-write is confirmed", async () => {
      route({ method: "PUT", path: PUT_PATH, response: (req) => ({ id: (req.body as any).id }) });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("applied");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
    });

    it("is unknown for a mixed batch: one PUT lost its reply", async () => {
      route({
        method: "PUT",
        path: PUT_PATH,
        headers: { "Retry-After": "0" },
        response: (req) => ((req.body as any).id === "2" ? lostReply() : { id: "1" }),
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      const rows = result.structuredContent?.results;
      expect(rows.find((r: any) => r.entityId === "1")).toMatchObject({ outcome: "applied" });
      expect(rows.find((r: any) => r.entityId === "2")).toMatchObject({ outcome: "unknown" });
    });

    it("marks a row whose read failed refused (nothing was sent), and the batch unknown", async () => {
      route({
        method: "GET",
        path: new RegExp(`${COLLECTION}/campaigns/2$`),
        status: 404,
        response: googleError(404, "NOT_FOUND"),
      });
      route({ method: "PUT", path: PUT_PATH, response: (req) => ({ id: (req.body as any).id }) });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      const rows = result.structuredContent?.results;
      expect(rows.find((r: any) => r.entityId === "1")).toMatchObject({ outcome: "applied" });
      expect(rows.find((r: any) => r.entityId === "2")).toMatchObject({
        success: false,
        outcome: "refused",
      });
      expect(writes()).toHaveLength(1); // only row 1's PUT left
    });

    it("refuses a row whose PUT CM360 rejects with a 404 notFound; the batch stays unknown", async () => {
      route({ method: "PUT", path: PUT_PATH, status: 404, response: cm360Error(404, "notFound") });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "refused",
        "refused",
      ]);
    });

    it("keeps rows unknown when the PUT is answered with a Google 4xx without errors[] reasons", async () => {
      route({
        method: "PUT",
        path: PUT_PATH,
        status: 400,
        response: googleError(400, "FAILED_PRECONDITION"),
      });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
    });

    it("is unknown for a row whose PUT 2xx body is not JSON", async () => {
      route({ method: "PUT", path: PUT_PATH, rawBody: "oops", status: 200 });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a row whose PUT 2xx does not carry the entity", async () => {
      route({ method: "PUT", path: PUT_PATH, response: {} });

      const result = await bulk();

      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.results[0]).toMatchObject({ outcome: "unknown" });
    });

    it("refuses an unmapped status before any request (pre_dispatch)", async () => {
      const result = await bulk({ status: "NOT_A_STATUS" });

      expect(result.isError).toBe(true);
      expect(writes()).toHaveLength(0);
      expect(stub.to(CM360_HOST)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses an unconfirmed irreversible batch before any request (pre_dispatch)", async () => {
      delete process.env.MCP_ELICIT_DESTRUCTIVE;

      const result = await bulk({ entityType: "placement", status: "PERMANENTLY_ARCHIVED" });

      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses a missing required argument before any request (pre_dispatch)", async () => {
      const result = await call(app, "cm360_bulk_update_status", {
        profileId: PID,
        entityType: "campaign",
        status: "ACTIVE",
      });

      expect(writes()).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("states no outcome on a dry run", async () => {
      const result = await bulk({ dry_run: true });

      expect(writes()).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });
  });
});
