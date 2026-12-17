// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Every Google Ads write tool states what its write did (#422, #444): applied,
 * refused with evidence, or unknown. Driven through the real HTTP transport,
 * the real header auth strategy (the real refresh-token adapter), the real
 * session services and the real Google Ads client; only `fetch` is replaced, by
 * a recorder that stands in for googleads.googleapis.com (tests/helpers/wire.ts),
 * so each test sees both the answer the client gets and how many requests left
 * the process.
 *
 * basis: a Google Ads write is `POST /v26/customers/{id}/{collection}:mutate`
 * answered `{ "results": [{ "resourceName": … }] }`; with `partialFailure` it is
 * answered 2xx and names failed operations in `partialFailureError.details[]
 * .errors[].location.fieldPathElements` (`operations`, `index`), leaving an
 * empty object at their `results[]` position (gads-wire-requests.test.ts and
 * the Discovery document it cites, `MutateOperationResult`, `GoogleAdsFailure`);
 * Google's request id is the `request-id` response header (docs/write-outcome.md).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeOutcomeSchema } from "@cesteral/contract-schema";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { rateLimiter } from "../../src/utils/platform.js";
import { GADS_RETRY_CONFIG } from "../../src/services/gads/gads-http-client.js";
import { allTools as gadsToolDefinitions } from "../../src/mcp-server/tools/definitions/index.js";
import {
  installFetchStub,
  GADS_HOST,
  TEST_CREDENTIALS,
  type FetchStub,
  type WireRequest,
} from "../helpers/wire.js";

const CID = "1234567890";
const REQUEST_ID = "gads-req-0123456789";
const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config: any = {
  serviceName: "gads-mcp-test",
  port: 3004,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "gads-headers",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "gads-mcp-test",
  gadsApiBaseUrl: "https://googleads.googleapis.com/v26",
  gadsRateLimitPerMinute: 100,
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
      "x-gads-client-id": TEST_CREDENTIALS.clientId,
      "x-gads-client-secret": TEST_CREDENTIALS.clientSecret,
      "x-gads-refresh-token": TEST_CREDENTIALS.refreshToken,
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

/** Writes that left the process: `:mutate` POSTs that were not `validateOnly`. */
const writes = (stub: FetchStub): WireRequest[] =>
  stub.requests.filter(
    (r) =>
      r.host === GADS_HOST &&
      r.method === "POST" &&
      r.path.endsWith(":mutate") &&
      (r.body as { validateOnly?: boolean })?.validateOnly !== true
  );

const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeSchema.parse(result.structuredContent?.writeOutcome);

const mutateOk = (...resourceNames: string[]) => ({
  results: resourceNames.map((resourceName) => ({ resourceName })),
});

/** Google's own error format (`error.status`, `GoogleAdsFailure` details). */
const googleError = (
  status: string,
  code: number,
  message = "The request is invalid.",
  errorCode: Record<string, string> = { requestError: "BAD_RESOURCE_ID" }
) => ({
  error: {
    code,
    message,
    status,
    details: [
      {
        "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
        errors: [{ errorCode, message }],
        requestId: REQUEST_ID,
      },
    ],
  },
});

/**
 * GADS_DEFINITIVE_REJECTION_STATUSES with their documented HTTP status.
 * UNAUTHENTICATED (401) is pinned in tests/services/gads-write-outcome.test.ts:
 * through the transport a 401 drops the session (`onAuthError`), which is not
 * what these tests drive.
 */
const DEFINITIVE: Array<[string, number]> = [
  ["INVALID_ARGUMENT", 400],
  ["FAILED_PRECONDITION", 400],
  ["OUT_OF_RANGE", 400],
  ["PERMISSION_DENIED", 403],
  ["NOT_FOUND", 404],
  ["ALREADY_EXISTS", 409],
];

const partialFailure = (...failed: Array<{ index: number; message: string }>) => ({
  code: 3,
  message: "Multiple errors in 'details'.",
  details: [
    {
      "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
      errors: failed.map(({ index, message }) => ({
        errorCode: { mutateError: "RESOURCE_NOT_FOUND" },
        message,
        location: { fieldPathElements: [{ fieldName: "operations", index }] },
      })),
    },
  ],
});

describe("Google Ads write tools state their write outcome (#444)", () => {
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

  /** Route every `:mutate` of a collection (or any) with `route`. */
  const mutate = (route: Record<string, unknown>, collection = "[A-Za-z]+") =>
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: new RegExp(`/customers/${CID}/${collection}:mutate$`),
      ...route,
    });

  describe("the declaration", () => {
    const declared = [
      "gads_adjust_bids",
      "gads_attach_creative",
      "gads_bulk_create_entities",
      "gads_bulk_mutate",
      "gads_bulk_update_status",
      "gads_create_entity",
      "gads_duplicate_entity",
      "gads_remove_entity",
      "gads_update_entity",
      "gads_upload_image",
      "gads_upload_video",
    ];

    it.each(declared)("%s declares writeOutcomeVersion 1 and lists writeOutcome", (name) => {
      const tool = gadsToolDefinitions.find((t: any) => t.name === name) as any;
      expect(tool.annotations.cesteral.writeOutcomeVersion).toBe(1);
      expect(Object.keys(tool.outputSchema.shape)).toContain("writeOutcome");
      expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
    });
  });

  describe("gads_update_entity (the single-entity write path)", () => {
    const args = (extra: Record<string, unknown> = {}) => ({
      entityType: "adGroup",
      customerId: CID,
      entityId: "777",
      data: { status: "PAUSED" },
      updateMask: "status",
      ...extra,
    });
    const route = (r: Record<string, unknown>) => mutate(r, "adGroups");

    it("refuses an empty payload before any Google Ads write, with evidence", async () => {
      const result = await call(app, "gads_update_entity", args({ data: {} }));

      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
      expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
    });

    it("refuses a missing required argument before any write (the SDK's input validation)", async () => {
      const { updateMask: _omit, ...withoutMask } = args();
      const result = await call(app, "gads_update_entity", withoutMask);

      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is unknown, with no refusal claimed, when the request times out", async () => {
      route({
        response: () => {
          throw new DOMException("The operation was aborted", "AbortError");
        },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(1); // a timeout is never re-sent
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when Google Ads applies the write and the reply is lost", async () => {
      let applied = 0;
      route({
        response: () => {
          applied++; // Google Ads processed the write...
          throw new TypeError("fetch failed"); // ...and the connection dropped.
        },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(applied).toBe(1);
      expect(writes(stub)).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 5xx, sent once, and keeps Google's request id", async () => {
      route({
        status: 503,
        response: googleError("UNAVAILABLE", 503, "The service is currently unavailable."),
        headers: { "request-id": REQUEST_ID },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.operationId).toBe(REQUEST_ID);
    });

    it.each(DEFINITIVE)(
      "is refused, with Google's evidence, for a %s %i in Google Ads' own error format (#493)",
      async (status, code) => {
        route({
          status: code,
          response: googleError(status, code),
          headers: { "request-id": REQUEST_ID },
        });

        const result = await call(app, "gads_update_entity", args());

        expect(result.isError).toBe(true);
        expect(writes(stub)).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("refused");
        expect(outcome.evidence).toMatchObject({
          kind: "upstream_rejection",
          httpStatus: code,
          platformCode: status,
        });
        expect((outcome.evidence as { body?: string }).body).toContain("GoogleAdsFailure");
        expect(outcome.operationId).toBe(REQUEST_ID);
      }
    );

    it.each([
      ["ABORTED", 409],
      ["CANCELLED", 499],
      ["UNKNOWN_STATUS", 400],
    ])("stays unknown for %s %i, a status outside the set", async (status, code) => {
      route({ status: code, response: googleError(status, code) });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it.each([
      ["INTERNAL", 500],
      ["UNAVAILABLE", 503],
      ["DEADLINE_EXCEEDED", 504],
    ])("stays unknown for %s %i, a server error, sent once", async (status, code) => {
      route({ status: code, response: googleError(status, code) });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is refused for a RESOURCE_EXHAUSTED 429 whose only error is the documented rate-limit rejection", async () => {
      route({
        status: 429,
        response: googleError("RESOURCE_EXHAUSTED", 429, "Too many requests.", {
          quotaError: "RESOURCE_TEMPORARILY_EXHAUSTED",
        }),
      });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({
        httpStatus: 429,
        platformCode: "RESOURCE_EXHAUSTED",
      });
    });

    it("stays unknown for a RESOURCE_EXHAUSTED 429 with any other quota error", async () => {
      route({
        status: 429,
        response: googleError("RESOURCE_EXHAUSTED", 429, "Quota exhausted.", {
          quotaError: "RESOURCE_EXHAUSTED",
        }),
      });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("stays unknown for a Google error envelope with no GoogleAdsFailure (a Google front end's error)", async () => {
      route({
        status: 403,
        response: { error: { code: 403, message: "Forbidden", status: "PERMISSION_DENIED" } },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(outcomeOf(result).state).toBe("unknown");
    });

    it.each([
      ["NOT_FOUND", 429],
      ["INVALID_ARGUMENT", 404],
      ["PERMISSION_DENIED", 400],
    ])(
      "stays unknown for %s on HTTP %i (code matches, but not the documented pair), sent once",
      async (status, code) => {
        route({
          status: code,
          response: googleError(status, code),
          headers: { "Retry-After": "0" },
        });

        const result = await call(app, "gads_update_entity", args());

        expect(writes(stub)).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      }
    );

    it("stays unknown when the envelope's code disagrees with the HTTP status", async () => {
      route({ status: 400, response: googleError("NOT_FOUND", 404) });

      const result = await call(app, "gads_update_entity", args());

      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 4xx that is not Google's format (a proxy's plain-text 400)", async () => {
      route({
        status: 400,
        rawBody: "Bad Request: upstream proxy refused the request",
        contentType: "text/plain",
      });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("never re-sends a write that got an ambiguous answer, whatever the retry budget", async () => {
      let answers = 0;
      route({
        status: (): number => (++answers === 1 ? 502 : 400),
        response: () => googleError("INVALID_ARGUMENT", 400),
      });

      const result = await call(app, "gads_update_entity", args());

      // A second POST would get a 400 that must never stand in for the unresolved 502.
      expect(GADS_RETRY_CONFIG.maxRetries).toBeGreaterThan(0);
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("does not re-send a POST after a 429 that is not shown to be the platform's own throttle", async () => {
      let answers = 0;
      route({
        // The recorder builds the body first, then the status.
        response: () => {
          answers++;
          return answers === 1
            ? googleError("RESOURCE_EXHAUSTED", 429, "Too many requests.")
            : mutateOk(`customers/${CID}/adGroups/777`);
        },
        status: (): number => (answers === 1 ? 429 : 200),
        headers: { "Retry-After": "0" },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
    });

    it("is unknown when the 200 body is unreadable, and keeps the request id", async () => {
      route({
        rawBody: "<html>not json</html>",
        contentType: "text/html",
        headers: { "request-id": REQUEST_ID },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.operationId).toBe(REQUEST_ID);
    });

    it("is unknown when a 200 carries no result", async () => {
      route({ response: {} });

      const result = await call(app, "gads_update_entity", args());

      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when a 200 reports a partial failure, never applied", async () => {
      route({
        response: {
          results: [{}],
          partialFailureError: partialFailure({ index: 0, message: "not found" }),
        },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is applied when Google Ads returns the resource name, with its request id", async () => {
      route({
        response: mutateOk(`customers/${CID}/adGroups/777`),
        headers: { "request-id": REQUEST_ID },
      });

      const result = await call(app, "gads_update_entity", args());

      expect(result.isError).toBeFalsy();
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
    });

    it("states no outcome on a dry run, which writes nothing", async () => {
      route({ response: {} });

      const result = await call(app, "gads_update_entity", args({ dry_run: true }));

      expect(writes(stub)).toHaveLength(0);
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
    });
  });

  describe("gads_create_entity", () => {
    const args = (data: Record<string, unknown> = { name: "B", amountMicros: "1000000" }) => ({
      entityType: "campaignBudget",
      customerId: CID,
      data,
    });
    const route = (r: Record<string, unknown>) => mutate(r, "campaignBudgets");

    it("refuses an empty payload before any write", async () => {
      const result = await call(app, "gads_create_entity", args({}));
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("is applied on a resource name", async () => {
      route({ response: mutateOk(`customers/${CID}/campaignBudgets/5`) });
      const result = await call(app, "gads_create_entity", args());
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("is unknown for a 5xx, and the create is sent once", async () => {
      route({ status: 500, response: googleError("INTERNAL", 500) });
      const result = await call(app, "gads_create_entity", args());
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when a 200 carries no result, and for a timeout", async () => {
      route({ response: {} });
      expect(outcomeOf(await call(app, "gads_create_entity", args())).state).toBe("unknown");

      route({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await call(app, "gads_create_entity", args());
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });

  describe("gads_remove_entity", () => {
    const args = { entityType: "campaign", customerId: CID, entityId: "55" };
    const route = (r: Record<string, unknown>) => mutate(r, "campaigns");

    it("is applied on a resource name", async () => {
      route({ response: mutateOk(`customers/${CID}/campaigns/55`) });
      const result = await call(app, "gads_remove_entity", args);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("is unknown for a 5xx, sent once, and never refused on a later 404", async () => {
      let answers = 0;
      route({
        status: (): number => (++answers === 1 ? 503 : 404),
        response: () => googleError("NOT_FOUND", 404),
      });
      const result = await call(app, "gads_remove_entity", args);
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when a 200 carries no result", async () => {
      route({ response: {} });
      expect(outcomeOf(await call(app, "gads_remove_entity", args)).state).toBe("unknown");
    });

    it("refuses a missing required argument before any write", async () => {
      const result = await call(app, "gads_remove_entity", { entityType: "campaign" });
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });
  });

  describe("gads_duplicate_entity", () => {
    const args = { entityType: "campaign", customerId: CID, entityId: "321" };
    const SOURCE = {
      resourceName: `customers/${CID}/campaigns/321`,
      id: "321",
      name: "Source",
      status: "PAUSED",
      advertisingChannelType: "SEARCH",
      startDateTime: "2099-10-01 00:00:00",
      endDateTime: "2099-12-31 23:59:59",
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
      campaignBudget: `customers/${CID}/campaignBudgets/444`,
      biddingStrategyType: "TARGET_CPA",
      targetCpa: { targetCpaMicros: "2500000" },
    };
    const source = () =>
      stub.route({
        method: "POST",
        host: GADS_HOST,
        path: `/v26/customers/${CID}/googleAds:search`,
        response: { results: [{ campaign: SOURCE }] },
      });

    it("is refused before any write when the source cannot be read", async () => {
      stub.route({
        method: "POST",
        host: GADS_HOST,
        path: `/v26/customers/${CID}/googleAds:search`,
        response: { results: [] },
      });
      const result = await call(app, "gads_duplicate_entity", args);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("is applied when Google Ads names the copy", async () => {
      source();
      mutate({ response: mutateOk(`customers/${CID}/campaigns/322`) }, "campaigns");
      const result = await call(app, "gads_duplicate_entity", args);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("is unknown for a 2xx with no copy, and for a 5xx sent once", async () => {
      source();
      mutate({ response: {} }, "campaigns");
      expect(outcomeOf(await call(app, "gads_duplicate_entity", args)).state).toBe("unknown");

      mutate({ status: 502, response: googleError("UNAVAILABLE", 502) }, "campaigns");
      const result = await call(app, "gads_duplicate_entity", args);
      expect(writes(stub)).toHaveLength(2); // one per call, none re-sent
      expect(outcomeOf(result).state).toBe("unknown");
    });

    describe("with a new budget (the source's is not explicitly shared)", () => {
      const sourceWithUnsharedBudget = () =>
        stub.route({
          method: "POST",
          host: GADS_HOST,
          path: `/v26/customers/${CID}/googleAds:search`,
          response: {
            results: [
              {
                campaign: SOURCE,
                campaignBudget: {
                  amountMicros: "10000000",
                  period: "DAILY",
                  explicitlyShared: false,
                },
              },
            ],
          },
        });
      const atomic = (route: Record<string, unknown>) => mutate(route, "googleAds");

      it("is applied only when the answer names both the budget and the copy", async () => {
        sourceWithUnsharedBudget();
        atomic({
          response: {
            mutateOperationResponses: [
              { campaignBudgetResult: { resourceName: `customers/${CID}/campaignBudgets/445` } },
              { campaignResult: { resourceName: `customers/${CID}/campaigns/322` } },
            ],
          },
        });
        expect(outcomeOf(await call(app, "gads_duplicate_entity", args)).state).toBe("applied");

        atomic({
          response: {
            mutateOperationResponses: [
              { campaignBudgetResult: { resourceName: `customers/${CID}/campaignBudgets/446` } },
            ],
          },
        });
        expect(outcomeOf(await call(app, "gads_duplicate_entity", args)).state).toBe("unknown");
      });

      it("is refused for Google's rejection of the atomic request (nothing applied)", async () => {
        sourceWithUnsharedBudget();
        atomic({ status: 400, response: googleError("INVALID_ARGUMENT", 400) });
        const result = await call(app, "gads_duplicate_entity", args);
        expect(writes(stub)).toHaveLength(1);
        expect(outcomeOf(result).state).toBe("refused");
      });
    });
  });

  describe("gads_attach_creative", () => {
    const args = {
      customerId: CID,
      adGroupId: "9876543210",
      name: "Banner",
      imageAssetResourceName: `customers/${CID}/assets/42`,
      finalUrl: "https://example.com/landing",
    };
    const route = (r: Record<string, unknown>) => mutate(r, "adGroupAds");

    it("is applied when Google Ads returns the ad group ad", async () => {
      route({ response: mutateOk(`customers/${CID}/adGroupAds/9876543210~555`) });
      const result = await call(app, "gads_attach_creative", args);
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("is unknown, not refused, when Google Ads answers 2xx with no ad group ad", async () => {
      route({ response: {} });
      const result = await call(app, "gads_attach_creative", args);
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 5xx and a timeout, each sent once", async () => {
      route({ status: 500, response: googleError("INTERNAL", 500) });
      expect(outcomeOf(await call(app, "gads_attach_creative", args)).state).toBe("unknown");
      route({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      expect(outcomeOf(await call(app, "gads_attach_creative", args)).state).toBe("unknown");
      expect(writes(stub)).toHaveLength(2);
    });

    it("refuses a missing required argument before any write", async () => {
      const { finalUrl: _omit, ...rest } = args;
      const result = await call(app, "gads_attach_creative", rest);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });
  });

  describe("gads_upload_image and gads_upload_video", () => {
    const image = { customerId: CID, name: "Banner", mediaUrl: "https://media.example.test/b.png" };
    const video = { customerId: CID, name: "Spot", youtubeVideoId: "dQw4w9WgXcQ" };
    const route = (r: Record<string, unknown>) => mutate(r, "assets");
    const media = (r: Record<string, unknown> = {}) =>
      stub.route({
        method: "GET",
        host: "media.example.test",
        path: "/b.png",
        rawBody: "png-bytes",
        contentType: "image/png",
        ...r,
      });

    it("upload_image is applied on a resource name", async () => {
      media();
      route({ response: mutateOk(`customers/${CID}/assets/9`) });
      const result = await call(app, "gads_upload_image", image);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("upload_image refuses a download that fails before any write", async () => {
      media({ status: 404, rawBody: "gone" });
      const result = await call(app, "gads_upload_image", image);
      expect(result.isError).toBe(true);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("upload_image refuses an unsupported content type before any write", async () => {
      media({ contentType: "application/pdf" });
      const result = await call(app, "gads_upload_image", image);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("upload_image is unknown for a 5xx, a timeout and a 2xx with no result", async () => {
      media();
      route({ status: 503, response: googleError("UNAVAILABLE", 503) });
      expect(outcomeOf(await call(app, "gads_upload_image", image)).state).toBe("unknown");
      route({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      expect(outcomeOf(await call(app, "gads_upload_image", image)).state).toBe("unknown");
      route({ response: {} });
      expect(outcomeOf(await call(app, "gads_upload_image", image)).state).toBe("unknown");
      expect(writes(stub)).toHaveLength(3);
    });

    it("upload_video is applied on a resource name", async () => {
      route({ response: mutateOk(`customers/${CID}/assets/10`) });
      const result = await call(app, "gads_upload_video", video);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("upload_video is unknown for a 5xx sent once and a 2xx with no result", async () => {
      route({ status: 500, response: googleError("INTERNAL", 500) });
      expect(outcomeOf(await call(app, "gads_upload_video", video)).state).toBe("unknown");
      route({ response: {} });
      expect(outcomeOf(await call(app, "gads_upload_video", video)).state).toBe("unknown");
      expect(writes(stub)).toHaveLength(2);
    });

    it("upload_video refuses a missing required argument before any write", async () => {
      const result = await call(app, "gads_upload_video", { customerId: CID, name: "Spot" });
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });
  });

  describe("bulk tools", () => {
    const ids = ["1", "2", "3"];
    const status = { entityType: "campaign", customerId: CID, entityIds: ids, status: "PAUSED" };
    const campaignsRoute = (r: Record<string, unknown>) => mutate(r, "campaigns");

    it("bulk_update_status: every row applied is an applied batch", async () => {
      campaignsRoute({
        response: mutateOk(...ids.map((i) => `customers/${CID}/campaigns/${i}`)),
      });
      const result = await call(app, "gads_bulk_update_status", status);
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
        "applied",
      ]);
      expect(outcomeOf(result).state).toBe("applied");
      // One request, `partialFailure: true`.
      expect(writes(stub)).toHaveLength(1);
      expect((writes(stub)[0].body as any).partialFailure).toBe(true);
    });

    it("bulk_update_status: a partial failure is a mixed batch, unknown, and the failed row is never applied", async () => {
      campaignsRoute({
        response: {
          results: [
            { resourceName: `customers/${CID}/campaigns/1` },
            {},
            { resourceName: `customers/${CID}/campaigns/3` },
          ],
          partialFailureError: partialFailure({ index: 1, message: "campaign 2 not found" }),
        },
      });
      const result = await call(app, "gads_bulk_update_status", status);
      const rows = result.structuredContent?.results;
      expect(rows.map((r: any) => r.outcome)).toEqual(["applied", "unknown", "applied"]);
      expect(rows.map((r: any) => r.success)).toEqual([true, false, true]);
      expect(rows[1].error).toContain("not found");
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
    });

    it("bulk_update_status: a 2xx without results leaves every row unknown", async () => {
      campaignsRoute({ response: {} });
      const result = await call(app, "gads_bulk_update_status", status);
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_update_status: a timeout leaves every row unknown, never refused", async () => {
      campaignsRoute({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await call(app, "gads_bulk_update_status", status);
      expect(writes(stub)).toHaveLength(1);
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_update_status: a 4xx in Google's format is unknown per row, sent once (partialFailure is always on)", async () => {
      campaignsRoute({ status: 400, response: googleError("INVALID_ARGUMENT", 400) });
      const result = await call(app, "gads_bulk_update_status", status);
      expect(writes(stub)).toHaveLength(1);
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_update_status: a missing required argument is refused before any request", async () => {
      const { entityIds: _omit, ...rest } = status;
      const result = await call(app, "gads_bulk_update_status", rest);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("bulk_create_entities: rows state their outcome, and a failed row is not applied", async () => {
      mutate(
        {
          response: {
            results: [{ resourceName: `customers/${CID}/campaignBudgets/1` }, {}],
            partialFailureError: partialFailure({ index: 1, message: "duplicate name" }),
          },
        },
        "campaignBudgets"
      );
      const result = await call(app, "gads_bulk_create_entities", {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }, { name: "b" }],
      });
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_create_entities: a row with no result and no error is not applied", async () => {
      mutate(
        { response: { results: [{ resourceName: `customers/${CID}/campaignBudgets/1` }] } },
        "campaignBudgets"
      );
      const result = await call(app, "gads_bulk_create_entities", {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }, { name: "b" }],
      });
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "unknown",
      ]);
    });

    it("bulk_create_entities: every row applied is an applied batch", async () => {
      mutate(
        {
          response: mutateOk(
            `customers/${CID}/campaignBudgets/1`,
            `customers/${CID}/campaignBudgets/2`
          ),
        },
        "campaignBudgets"
      );
      const result = await call(app, "gads_bulk_create_entities", {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }, { name: "b" }],
      });
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("bulk_create_entities: an empty item is refused before any request", async () => {
      const result = await call(app, "gads_bulk_create_entities", {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }, {}],
      });
      expect(writes(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("bulk_create_entities: a timeout and a 5xx are unknown, sent once", async () => {
      mutate(
        {
          response: () => {
            throw new DOMException("aborted", "AbortError");
          },
        },
        "campaignBudgets"
      );
      const input = {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }],
      };
      expect(outcomeOf(await call(app, "gads_bulk_create_entities", input)).state).toBe("unknown");
      mutate({ status: 503, response: googleError("UNAVAILABLE", 503) }, "campaignBudgets");
      expect(outcomeOf(await call(app, "gads_bulk_create_entities", input)).state).toBe("unknown");
      expect(writes(stub)).toHaveLength(2);
    });

    const bulk = (extra: Record<string, unknown> = {}) => ({
      entityType: "campaign",
      customerId: CID,
      operations: [
        { update: { resourceName: `customers/${CID}/campaigns/1`, name: "a" }, updateMask: "name" },
        { update: { resourceName: `customers/${CID}/campaigns/2`, name: "b" }, updateMask: "name" },
      ],
      ...extra,
    });

    it("bulk_mutate: an atomic answer that confirms every operation is applied", async () => {
      campaignsRoute({
        response: mutateOk(`customers/${CID}/campaigns/1`, `customers/${CID}/campaigns/2`),
        headers: { "request-id": REQUEST_ID },
      });
      const result = await call(app, "gads_bulk_mutate", bulk());
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
      expect(outcomeOf(result)).toMatchObject({ state: "applied" });
      expect(result.structuredContent?.successCount).toBe(2);
    });

    it("bulk_mutate: partialFailure rows state per-operation outcomes, and the batch is unknown", async () => {
      campaignsRoute({
        response: {
          results: [{ resourceName: `customers/${CID}/campaigns/1` }, {}],
          partialFailureError: partialFailure({ index: 1, message: "campaign 2 not found" }),
        },
      });
      const result = await call(app, "gads_bulk_mutate", bulk({ partialFailure: true }));
      expect(result.structuredContent?.results).toEqual([
        {
          index: 0,
          success: true,
          outcome: "applied",
          resourceName: `customers/${CID}/campaigns/1`,
        },
        { index: 1, success: false, outcome: "unknown", error: "campaign 2 not found" },
      ]);
      expect(result.structuredContent?.successCount).toBe(1);
      expect(result.structuredContent?.failureCount).toBe(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_mutate: a 2xx that carries no results is unknown, not applied", async () => {
      campaignsRoute({ response: {} });
      const result = await call(app, "gads_bulk_mutate", bulk());
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "unknown",
        "unknown",
      ]);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_mutate: a timeout and a 5xx are unknown, never re-sent; a 4xx is unknown", async () => {
      campaignsRoute({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      expect(outcomeOf(await call(app, "gads_bulk_mutate", bulk())).state).toBe("unknown");
      campaignsRoute({ status: 502, response: googleError("UNAVAILABLE", 502) });
      expect(outcomeOf(await call(app, "gads_bulk_mutate", bulk())).state).toBe("unknown");
      campaignsRoute({ status: 400, response: googleError("UNKNOWN_STATUS", 400) });
      const result = await call(app, "gads_bulk_mutate", bulk());
      expect(outcomeOf(result).state).toBe("unknown");
      expect(writes(stub)).toHaveLength(3);
    });

    it("bulk_mutate: an atomic request (no partialFailure) rejected with INVALID_ARGUMENT is refused: nothing applied", async () => {
      campaignsRoute({ status: 400, response: googleError("INVALID_ARGUMENT", 400) });
      const result = await call(app, "gads_bulk_mutate", bulk());
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result)).toMatchObject({
        state: "refused",
        evidence: { kind: "upstream_rejection", httpStatus: 400, platformCode: "INVALID_ARGUMENT" },
      });
    });

    it("bulk_mutate: with partialFailure, a 4xx in the set is unknown, never refused", async () => {
      campaignsRoute({ status: 400, response: googleError("INVALID_ARGUMENT", 400) });
      const result = await call(app, "gads_bulk_mutate", bulk({ partialFailure: true }));
      expect(writes(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("bulk_create_entities (always partialFailure): a 4xx in the set is unknown, never refused", async () => {
      mutate({ status: 404, response: googleError("NOT_FOUND", 404) }, "campaignBudgets");
      const result = await call(app, "gads_bulk_create_entities", {
        entityType: "campaignBudget",
        customerId: CID,
        items: [{ name: "a" }],
      });
      expect(writes(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("bulk_mutate: a missing required argument is refused before any request", async () => {
      const { operations: _omit, ...rest } = bulk();
      const result = await call(app, "gads_bulk_mutate", rest);
      expect(writes(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    describe("gads_adjust_bids", () => {
      const adjust = {
        customerId: CID,
        adjustments: [
          { adGroupId: "11", cpcBidMicros: "1500000" },
          { adGroupId: "22", cpcBidMicros: "2500000" },
        ],
      };
      const search = (response: unknown | ((req: WireRequest) => unknown), status = 200) =>
        stub.route({
          method: "POST",
          host: GADS_HOST,
          path: `/v26/customers/${CID}/googleAds:search`,
          status,
          response,
        });
      const agRoute = (r: Record<string, unknown>) => mutate(r, "adGroups");

      it("every ad group applied is an applied batch", async () => {
        search({ results: [{ adGroup: { id: "1", name: "AG", cpcBidMicros: "1000000" } }] });
        agRoute({ response: mutateOk(`customers/${CID}/adGroups/11`) });
        const result = await call(app, "gads_adjust_bids", adjust);
        expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
          "applied",
          "applied",
        ]);
        expect(outcomeOf(result).state).toBe("applied");
      });

      it("a failed read is a refused row (nothing was sent) and a lost update reply is unknown", async () => {
        let reads = 0;
        stub.route({
          method: "POST",
          host: GADS_HOST,
          path: `/v26/customers/${CID}/googleAds:search`,
          // The recorder builds the body first, then the status.
          status: (): number => (reads === 1 ? 400 : 200),
          response: () => {
            reads++;
            return reads === 1
              ? googleError("INVALID_ARGUMENT", 400)
              : { results: [{ adGroup: { id: "22", name: "AG", cpcBidMicros: "1000000" } }] };
          },
        });
        agRoute({
          response: () => {
            throw new TypeError("fetch failed");
          },
        });
        const result = await call(app, "gads_adjust_bids", adjust);
        expect(writes(stub)).toHaveLength(1);
        expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
          "refused",
          "unknown",
        ]);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("a 2xx update without a resource name is unknown, not applied", async () => {
        search({ results: [{ adGroup: { id: "1", name: "AG", cpcBidMicros: "1000000" } }] });
        agRoute({ response: {} });
        const result = await call(app, "gads_adjust_bids", adjust);
        expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
          "unknown",
          "unknown",
        ]);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("an update Google Ads rejects with NOT_FOUND is a refused row; the batch stays unknown", async () => {
        search({ results: [{ adGroup: { id: "1", name: "AG", cpcBidMicros: "1000000" } }] });
        agRoute({ status: 404, response: googleError("NOT_FOUND", 404) });
        const result = await call(app, "gads_adjust_bids", adjust);
        expect(writes(stub)).toHaveLength(2);
        expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
          "refused",
          "refused",
        ]);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("a 5xx on an update is unknown and the update is sent once per ad group", async () => {
        search({ results: [{ adGroup: { id: "1", name: "AG", cpcBidMicros: "1000000" } }] });
        agRoute({ status: 503, response: googleError("UNAVAILABLE", 503) });
        const result = await call(app, "gads_adjust_bids", adjust);
        expect(writes(stub)).toHaveLength(2);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("a non-numeric ad group id is a refused row, before any request", async () => {
        const result = await call(app, "gads_adjust_bids", {
          customerId: CID,
          adjustments: [{ adGroupId: "abc", cpcBidMicros: "1500000" }],
        });
        expect(writes(stub)).toHaveLength(0);
        expect(result.structuredContent?.results[0].outcome).toBe("refused");
      });

      it("a missing required argument is refused before any request", async () => {
        const result = await call(app, "gads_adjust_bids", { customerId: CID });
        expect(writes(stub)).toHaveLength(0);
        expect(outcomeOf(result).state).toBe("refused");
      });
    });
  });
});
