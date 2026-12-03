// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import pino from "pino";
import {
  recordUpstreamRequest,
  getRecordedUpstreamRequests,
  clearRecordedUpstreamRequests,
  redactHeaders,
  redactUrl,
  truncateBody,
  MAX_CAPTURED_BODY_BYTES,
} from "../../src/utils/observability/http-request-recorder.js";
import { runWithRequestContext } from "../../src/utils/observability/request-context.js";
import { executeWithRetry } from "../../src/utils/http/retryable-fetch.js";
import type { FetchWithTimeoutFn } from "../../src/utils/http/retryable-fetch.js";

const logger = pino({ level: "silent" });

describe("redactHeaders", () => {
  it("redacts sensitive headers (case-insensitive)", () => {
    const out = redactHeaders({
      Authorization: "Bearer abc.def.ghi",
      "x-ttd-api-secret": "super-secret",
      "Content-Type": "application/json",
      "X-Goog-Api-Key": "key-123",
    });
    expect(out["Authorization"]).toBe("[REDACTED]");
    expect(out["x-ttd-api-secret"]).toBe("[REDACTED]");
    expect(out["X-Goog-Api-Key"]).toBe("[REDACTED]");
    expect(out["Content-Type"]).toBe("application/json");
  });

  it("handles Headers objects", () => {
    const h = new Headers();
    h.set("authorization", "Bearer x");
    h.set("x-request-id", "req-1");
    const out = redactHeaders(h);
    expect(out["authorization"]).toBe("[REDACTED]");
    expect(out["x-request-id"]).toBe("req-1");
  });

  it("redacts the developer-token header across separator spellings", () => {
    // Regression for security review Finding 4: the Google Ads `developer-token`
    // header must be redacted even though the pattern list spells it without a
    // hyphen. Matching is separator-insensitive, so every spelling is covered.
    const out = redactHeaders({
      "developer-token": "dev-secret-1",
      DeveloperToken: "dev-secret-2",
      developer_token: "dev-secret-3",
    });
    expect(out["developer-token"]).toBe("[REDACTED]");
    expect(out["DeveloperToken"]).toBe("[REDACTED]");
    expect(out["developer_token"]).toBe("[REDACTED]");
  });

  it("returns empty object for undefined", () => {
    expect(redactHeaders(undefined)).toEqual({});
  });
});

describe("redactUrl", () => {
  it("redacts sensitive query parameters", () => {
    const out = redactUrl("https://graph.facebook.com/v24.0/me?access_token=EAABwzLix&fields=name");
    expect(out).not.toContain("EAABwzLix");
    expect(out).toContain("access_token=%5BREDACTED%5D");
    expect(out).toContain("fields=name");
  });

  it("redacts common token / secret / signature param names case-insensitively", () => {
    const out = redactUrl(
      "https://api.example.com/x?api_key=k&Signature=s&refresh_token=r&password=p&safe=ok"
    );
    expect(out).not.toContain("k&");
    expect(out).not.toMatch(/Signature=s(?!\w)/);
    expect(out).not.toContain("refresh_token=r");
    expect(out).not.toContain("password=p");
    expect(out).toContain("safe=ok");
  });

  it("leaves URLs without sensitive params unchanged", () => {
    expect(redactUrl("https://api.example.com/x?foo=1&bar=2")).toBe(
      "https://api.example.com/x?foo=1&bar=2"
    );
  });

  it("returns the input unchanged when it isn't a parseable URL", () => {
    expect(redactUrl("not a url")).toBe("not a url");
    expect(redactUrl("")).toBe("");
  });
});

describe("truncateBody", () => {
  it("returns undefined for nullish / empty input", () => {
    expect(truncateBody(undefined)).toBeUndefined();
    expect(truncateBody(null)).toBeUndefined();
    expect(truncateBody("")).toBeUndefined();
  });

  it("redacts bearer tokens in string bodies", () => {
    const out = truncateBody("got Bearer abc.def.ghi in body");
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("abc.def.ghi");
  });

  it("redacts access_token JSON fields", () => {
    const out = truncateBody(JSON.stringify({ access_token: "super-secret", other: "ok" }));
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("super-secret");
    expect(out).toContain("ok");
  });

  it("redacts secrets in form-urlencoded bodies", () => {
    // Regression for security review Finding 4: OAuth2 token-exchange / refresh
    // bodies are application/x-www-form-urlencoded, not JSON. The prior JSON-only
    // pattern left client_secret / refresh_token in the clear.
    const out = truncateBody(
      "grant_type=refresh_token&client_id=pub-123&client_secret=CS-leak&refresh_token=RT-leak"
    );
    expect(out).not.toContain("CS-leak");
    expect(out).not.toContain("RT-leak");
    expect(out).toContain("client_secret=[REDACTED]");
    expect(out).toContain("refresh_token=[REDACTED]");
    expect(out).toContain("client_id=pub-123"); // non-secret field preserved
  });

  it("redacts a signed JWT assertion in a form body", () => {
    const out = truncateBody("grant_type=urn:jwt-bearer&assertion=eyJhbGci.PAYLOAD.SIG");
    expect(out).not.toContain("eyJhbGci.PAYLOAD.SIG");
    expect(out).toContain("assertion=[REDACTED]");
  });

  it("truncates bodies that exceed the byte cap", () => {
    const big = "x".repeat(MAX_CAPTURED_BODY_BYTES + 1000);
    const out = truncateBody(big);
    expect(out!.length).toBeLessThan(big.length);
    expect(out).toContain("[TRUNCATED");
  });
});

describe("recordUpstreamRequest / ALS scoping", () => {
  it("no-ops outside a request context", () => {
    clearRecordedUpstreamRequests();
    recordUpstreamRequest({ method: "GET", url: "https://example.com", durationMs: 1 });
    // Outside of a context, the read still returns [] — the write is a no-op.
    expect(getRecordedUpstreamRequests()).toEqual([]);
  });

  it("records and reads within a context", () => {
    runWithRequestContext({ requestId: "r1", timestamp: new Date().toISOString() }, () => {
      recordUpstreamRequest({ method: "POST", url: "https://a", durationMs: 1 });
      recordUpstreamRequest({ method: "POST", url: "https://a", durationMs: 2, status: 400 });
      const entries = getRecordedUpstreamRequests();
      expect(entries).toHaveLength(2);
      expect(entries[1]!.status).toBe(400);
    });
  });

  it("redacts sensitive query params on the recorded url", () => {
    runWithRequestContext({ requestId: "r1", timestamp: new Date().toISOString() }, () => {
      recordUpstreamRequest({
        method: "GET",
        url: "https://graph.facebook.com/v24.0/me?access_token=EAABwzLix&fields=id",
        durationMs: 1,
      });
      const entries = getRecordedUpstreamRequests();
      expect(entries[0]!.url).not.toContain("EAABwzLix");
      expect(entries[0]!.url).toContain("fields=id");
    });
  });

  it("bounds the array to the most recent 20 entries", () => {
    runWithRequestContext({ requestId: "r1", timestamp: new Date().toISOString() }, () => {
      for (let i = 0; i < 25; i++) {
        recordUpstreamRequest({ method: "GET", url: `https://x/${i}`, durationMs: i });
      }
      const entries = getRecordedUpstreamRequests();
      expect(entries).toHaveLength(20);
      expect(entries[0]!.url).toBe("https://x/5");
      expect(entries[19]!.url).toBe("https://x/24");
    });
  });
});

describe("executeWithRetry integration", () => {
  it("records upstream failure with redacted body", async () => {
    const fetchFn: FetchWithTimeoutFn = async () =>
      new Response(JSON.stringify({ error: "invalid advertiser", access_token: "leak-me" }), {
        status: 400,
        statusText: "Bad Request",
      });

    await runWithRequestContext(
      { requestId: "r1", timestamp: new Date().toISOString() },
      async () => {
        await expect(
          executeWithRetry(
            { maxRetries: 0, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "TestPlatform" },
            {
              url: "https://api.example.com/endpoint",
              fetchOptions: {
                method: "POST",
                body: JSON.stringify({ campaignName: "x" }),
              },
              logger,
              getHeaders: async () => ({ Authorization: "Bearer secret-token" }),
              fetchFn,
            }
          )
        ).rejects.toThrow();

        const entries = getRecordedUpstreamRequests();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.status).toBe(400);
        expect(entries[0]!.method).toBe("POST");
        expect(entries[0]!.url).toBe("https://api.example.com/endpoint");
        expect(entries[0]!.requestBodyRedacted).toContain("campaignName");
        expect(entries[0]!.requestHeadersRedacted?.["Authorization"]).toBe("[REDACTED]");
        expect(entries[0]!.responseBodyRedacted).toContain("invalid advertiser");
        expect(entries[0]!.responseBodyRedacted).not.toContain("leak-me");
      }
    );
  });

  it("records one entry per retry attempt", async () => {
    let count = 0;
    const fetchFn: FetchWithTimeoutFn = async () => {
      count++;
      return new Response("boom", { status: 500, statusText: "Server Error" });
    };

    await runWithRequestContext(
      { requestId: "r2", timestamp: new Date().toISOString() },
      async () => {
        await expect(
          executeWithRetry(
            { maxRetries: 2, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "TestPlatform" },
            {
              url: "https://api.example.com/x",
              logger,
              getHeaders: async () => ({}),
              fetchFn,
            }
          )
        ).rejects.toThrow();

        expect(count).toBe(3);
        const entries = getRecordedUpstreamRequests();
        expect(entries).toHaveLength(3);
        expect(entries.map((e) => e.attempt)).toEqual([0, 1, 2]);
      }
    );
  });

  it("records 2xx envelope failures with the parsed response body", async () => {
    // Emulates TikTok/Snapchat: HTTP 200 but payload contains platform error.
    const envelopePayload = { code: 40002, message: "invalid advertiser id", data: null };
    const fetchFn: FetchWithTimeoutFn = async () =>
      new Response(JSON.stringify(envelopePayload), {
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "application/json" },
      });

    const { McpError, JsonRpcErrorCode } = await import("../../src/utils/mcp-errors.js");

    await runWithRequestContext(
      { requestId: "rEnv", timestamp: new Date().toISOString() },
      async () => {
        await expect(
          executeWithRetry(
            { maxRetries: 0, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "TestPlatform" },
            {
              url: "https://api.example.com/envelope",
              logger,
              getHeaders: async () => ({}),
              fetchFn,
              validateResponseBody: (body: unknown) => {
                const b = body as { code: number; message: string };
                if (b.code !== 0) {
                  throw new McpError(JsonRpcErrorCode.InvalidRequest, b.message, {
                    envelopeCode: b.code,
                  });
                }
                return b;
              },
            }
          )
        ).rejects.toThrow(/invalid advertiser id/);

        const entries = getRecordedUpstreamRequests();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.status).toBe(200);
        expect(entries[0]!.responseBodyRedacted).toContain("invalid advertiser id");
        expect(entries[0]!.responseBodyRedacted).toContain("40002");
      }
    );
  });

  it("does not include response body on successful envelope validation", async () => {
    const fetchFn: FetchWithTimeoutFn = async () =>
      new Response(JSON.stringify({ code: 0, data: { ok: true, secret: "should-not-leak" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    await runWithRequestContext(
      { requestId: "rOk", timestamp: new Date().toISOString() },
      async () => {
        const result = await executeWithRetry(
          { maxRetries: 0, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "TestPlatform" },
          {
            url: "https://api.example.com/ok",
            logger,
            getHeaders: async () => ({}),
            fetchFn,
            validateResponseBody: (body: unknown) => (body as { data: unknown }).data,
          }
        );

        expect(result).toEqual({ ok: true, secret: "should-not-leak" });
        const entries = getRecordedUpstreamRequests();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.status).toBe(200);
        expect(entries[0]!.responseBodyRedacted).toBeUndefined();
      }
    );
  });

  it("records network errors as the final attempt", async () => {
    const fetchFn: FetchWithTimeoutFn = async () => {
      throw new Error("ECONNREFUSED");
    };

    await runWithRequestContext(
      { requestId: "r3", timestamp: new Date().toISOString() },
      async () => {
        await expect(
          executeWithRetry(
            { maxRetries: 0, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "TestPlatform" },
            {
              url: "https://api.example.com/y",
              logger,
              getHeaders: async () => ({}),
              fetchFn,
            }
          )
        ).rejects.toThrow("ECONNREFUSED");

        const entries = getRecordedUpstreamRequests();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.networkError).toBe("ECONNREFUSED");
      }
    );
  });
});

describe("truncateBody with binary input", () => {
  it("records the byte count instead of serialising the bytes", () => {
    expect(truncateBody(Buffer.alloc(40 * 1024 * 1024))).toBe("[BINARY 41943040 bytes]");
    expect(truncateBody(new Uint8Array(3))).toBe("[BINARY 3 bytes]");
    expect(truncateBody(new ArrayBuffer(4))).toBe("[BINARY 4 bytes]");
    expect(truncateBody(Buffer.alloc(0))).toBeUndefined();
  });
});
