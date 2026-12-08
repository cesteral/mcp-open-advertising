// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * An upstream URL can carry a credential in its query string: TikTok's
 * `GET oauth2/advertiser/get/` takes the app secret as `secret=` (#447). Every
 * place this package writes an upstream URL down must write it redacted:
 * the outgoing-fetch trace span, the retry log, a timeout error, the
 * upstream-request trail and the error data.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tracing } from "@opentelemetry/sdk-node";
import { SpanKind } from "@opentelemetry/api";
import {
  buildAutoInstrumentations,
  redactedOutgoingUrlAttributes,
} from "../../src/utils/observability/telemetry.js";
import { fetchWithTimeout } from "../../src/utils/http/fetch-with-timeout.js";
import { executeWithRetry } from "../../src/utils/http/retryable-fetch.js";
import { getRecordedUpstreamRequests } from "../../src/utils/observability/http-request-recorder.js";
import { runWithRequestContext } from "../../src/utils/observability/request-context.js";

const SECRET = "s3cr3t-app-value";
const PATH = `/open_api/v1.3/oauth2/advertiser/get/?app_id=7001&secret=${SECRET}`;

describe("redactedOutgoingUrlAttributes", () => {
  it("replaces url.full and url.query when a query value is a credential", () => {
    const attrs = redactedOutgoingUrlAttributes({
      origin: "https://business-api.tiktok.com",
      path: PATH,
    });
    expect(attrs["url.full"]).toBe(
      "https://business-api.tiktok.com/open_api/v1.3/oauth2/advertiser/get/?app_id=7001&secret=%5BREDACTED%5D"
    );
    expect(attrs["url.query"]).toBe("?app_id=7001&secret=%5BREDACTED%5D");
  });

  it("leaves a URL with nothing to redact to the instrumentation", () => {
    expect(
      redactedOutgoingUrlAttributes({ origin: "https://x.test", path: "/a?advertiser_id=1" })
    ).toEqual({});
  });
});

describe("the production undici instrumentation", () => {
  let server: Server;
  let origin: string;
  const exporter = new tracing.InMemorySpanExporter();
  const provider = new tracing.BasicTracerProvider({
    spanProcessors: [new tracing.SimpleSpanProcessor(exporter)],
  });
  const instrumentations = buildAutoInstrumentations();

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"code":0,"data":{"list":[]}}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const instrumentation of instrumentations) {
      instrumentation.disable();
    }
  });

  afterAll(async () => {
    for (const instrumentation of instrumentations) instrumentation.disable();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("records the outgoing fetch with the secret redacted", async () => {
    const undici = instrumentations.find(
      (i) => i.instrumentationName === "@opentelemetry/instrumentation-undici"
    );
    expect(undici, "auto-instrumentations include undici").toBeDefined();
    undici!.setTracerProvider(provider);
    undici!.enable();
    try {
      const res = await fetch(`${origin}${PATH}`);
      await res.text();
    } finally {
      undici!.disable();
    }
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans().filter((s) => s.kind === SpanKind.CLIENT);
    expect(spans).toHaveLength(1);
    const attrs = spans[0]!.attributes;
    expect(attrs["url.full"]).toBe(
      `${origin}/open_api/v1.3/oauth2/advertiser/get/?app_id=7001&secret=%5BREDACTED%5D`
    );
    expect(attrs["url.query"]).toBe("?app_id=7001&secret=%5BREDACTED%5D");
    expect(JSON.stringify(spans[0]!.attributes)).not.toContain(SECRET);
  });
});

describe("fetch helpers", () => {
  const url = `https://business-api.tiktok.com${PATH}`;

  it("a timeout error names the redacted URL", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
          );
        })
    );
    try {
      const error = await fetchWithTimeout(url, 5).catch((e: Error) => e);
      expect(String(error)).toContain("secret=%5BREDACTED%5D");
      expect(String(error)).not.toContain(SECRET);
    } finally {
      spy.mockRestore();
    }
  });

  it("the retry log, the upstream trail and the error data hold no secret", async () => {
    const lines: unknown[] = [];
    const logger = {
      warn: (obj: unknown, msg?: string) => lines.push([obj, msg]),
      info: () => {},
      debug: () => {},
      error: (obj: unknown, msg?: string) => lines.push([obj, msg]),
    };
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response("upstream down", { status: 503 }))
      .mockResolvedValueOnce(new Response("still down", { status: 400 }));

    const { error, trail } = await runWithRequestContext(
      { requestId: "r1", timestamp: new Date().toISOString(), operation: "test" },
      async () => {
        const error = await executeWithRetry(
          { platformName: "TikTok", maxRetries: 1, initialBackoffMs: 1, maxBackoffMs: 1 },
          {
            url,
            fetchOptions: { method: "GET" },
            logger: logger as never,
            fetchFn,
            getHeaders: async () => ({ "Access-Token": "tok" }),
          }
        ).catch((e: unknown) => e);
        return { error, trail: getRecordedUpstreamRequests() };
      }
    );

    expect(fetchFn).toHaveBeenCalledTimes(2);
    // The real request still carries the secret: only what is written down is redacted.
    expect(fetchFn.mock.calls[0]![0]).toBe(url);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).toContain("secret=%5BREDACTED%5D");
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(trail.length).toBe(2);
    expect(JSON.stringify(trail)).not.toContain(SECRET);
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain(SECRET);
    expect(String((error as Error).message)).not.toContain(SECRET);
  });
});
