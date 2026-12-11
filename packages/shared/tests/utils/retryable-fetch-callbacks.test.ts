import { describe, it, expect, vi } from "vitest";
import {
  executeWithRetry,
  REJECTED_WITHOUT_PROCESSING,
} from "../../src/utils/http/retryable-fetch.js";
import type { RetryConfig, FetchWithTimeoutFn } from "../../src/utils/http/retryable-fetch.js";
import { McpError } from "../../src/utils/mcp-errors.js";
import pino from "pino";

const logger = pino({ level: "silent" });

const baseConfig: RetryConfig = {
  maxRetries: 1,
  initialBackoffMs: 1,
  maxBackoffMs: 1,
  platformName: "TestPlatform",
};

function createMockFetch(status: number, body: string | object = ""): FetchWithTimeoutFn {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return async () =>
    new Response(text, {
      status,
      statusText: status === 200 ? "OK" : "Error",
      headers: { "Content-Type": "application/json" },
    });
}

describe("executeWithRetry — isRetryable callback", () => {
  it("retries when isRetryable returns true for normally non-retryable status", async () => {
    let callCount = 0;
    const fetchFn: FetchWithTimeoutFn = async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: { code: 4 } }), {
          status: 400,
          statusText: "Bad Request",
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/test",
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        isRetryable: (_status, body) => {
          try {
            const parsed = JSON.parse(body);
            return parsed.error?.code === 4;
          } catch {
            return false;
          }
        },
      }
    );

    expect(result).toEqual({ success: true });
    expect(callCount).toBe(2);
  });

  it("does not retry when isRetryable returns false for normally retryable status", async () => {
    const fetchFn = createMockFetch(429, "rate limited");

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 1 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isRetryable: () => false,
        }
      )
    ).rejects.toThrow();
  });
});

describe("executeWithRetry — onResponse callback", () => {
  it("calls onResponse for successful responses", async () => {
    const onResponse = vi.fn();
    const fetchFn = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

    await executeWithRetry(baseConfig, {
      url: "https://api.example.com/test",
      logger,
      getHeaders: async () => ({}),
      fetchFn,
      onResponse,
    });

    expect(onResponse).toHaveBeenCalledOnce();
    const [response] = onResponse.mock.calls[0];
    expect(response.status).toBe(200);
  });

  it("calls onResponse for error responses", async () => {
    const onResponse = vi.fn();
    const fetchFn = createMockFetch(401, "Unauthorized");

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          onResponse,
        }
      )
    ).rejects.toThrow();

    expect(onResponse).toHaveBeenCalledOnce();
  });

  it("calls onResponse on each retry attempt", async () => {
    const onResponse = vi.fn();
    let callCount = 0;
    const fetchFn: FetchWithTimeoutFn = async () => {
      callCount++;
      if (callCount <= 2) {
        return new Response("error", { status: 500, statusText: "Server Error" });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    await executeWithRetry(
      { ...baseConfig, maxRetries: 2 },
      {
        url: "https://api.example.com/test",
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        onResponse,
      }
    );

    expect(onResponse).toHaveBeenCalledTimes(3);
  });
});

describe("executeWithRetry — buildErrorData callback", () => {
  it("merges extra data into McpError.data", async () => {
    const errorBody = JSON.stringify({
      error: { code: 190, type: "OAuthException", fbtrace_id: "trace-123" },
    });
    const fetchFn = createMockFetch(401, errorBody);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          buildErrorData: (_status, body) => {
            try {
              const parsed = JSON.parse(body);
              return {
                metaCode: parsed.error?.code,
                metaType: parsed.error?.type,
                fbtraceId: parsed.error?.fbtrace_id,
              };
            } catch {
              return {};
            }
          },
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(McpError);
      const mcpError = error as McpError;
      expect(mcpError.data?.metaCode).toBe(190);
      expect(mcpError.data?.metaType).toBe("OAuthException");
      expect(mcpError.data?.fbtraceId).toBe("trace-123");
      // Standard fields should still be present
      expect(mcpError.data?.httpStatus).toBe(401);
      return true;
    });
  });

  it("does not add extra data when buildErrorData is not provided", async () => {
    const fetchFn = createMockFetch(400, "Bad Request");

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      const mcpError = error as McpError;
      expect(mcpError.data?.metaCode).toBeUndefined();
      return true;
    });
  });
});

describe("executeWithRetry — buildNextAction callback", () => {
  it("overrides nextAction with a domain-specific hint", async () => {
    const errorBody = JSON.stringify({
      error: { code: 100, type: "OAuthException", message: "(#100) Unknown field foo" },
    });
    const fetchFn = createMockFetch(400, errorBody);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          buildNextAction: (_status, body, defaultHint) => {
            const parsed = JSON.parse(body);
            if (parsed.error?.code === 100) {
              return "Use validate_entity to confirm field names before retrying.";
            }
            return defaultHint;
          },
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      const mcpError = error as McpError;
      expect(mcpError.data?.nextAction).toBe(
        "Use validate_entity to confirm field names before retrying."
      );
      return true;
    });
  });

  it("falls back to the default nextAction when the hook returns it unchanged", async () => {
    const fetchFn = createMockFetch(404, "not found");

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          buildNextAction: (_status, _body, defaultHint) => defaultHint,
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      const mcpError = error as McpError;
      expect(mcpError.data?.nextAction).toContain("Verify the entity ID");
      return true;
    });
  });

  it("clears nextAction when the hook returns undefined", async () => {
    const fetchFn = createMockFetch(404, "not found");

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 0 },
        {
          url: "https://api.example.com/test",
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          buildNextAction: () => undefined,
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      const mcpError = error as McpError;
      expect(mcpError.data?.nextAction).toBeUndefined();
      return true;
    });
  });
});

describe("executeWithRetry — method-aware default 5xx retry (review C3)", () => {
  function countingFetch(status: number): { fetchFn: FetchWithTimeoutFn; calls: () => number } {
    let callCount = 0;
    const fetchFn: FetchWithTimeoutFn = async () => {
      callCount++;
      if (callCount === 1) {
        return new Response("upstream error", { status, statusText: "Error" });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    return { fetchFn, calls: () => callCount };
  }

  it("does NOT retry a POST on 5xx by default — an ambiguous failure after commit would duplicate the mutation", async () => {
    const { fetchFn, calls } = countingFetch(503);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 2 },
        {
          url: "https://api.example.com/entities",
          fetchOptions: { method: "POST", body: JSON.stringify({ name: "camp" }) },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
        }
      )
    ).rejects.toThrow();
    expect(calls()).toBe(1);
  });

  it("does NOT re-send a POST after a plain-text 429 — a proxy's 429 does not show the call never ran", async () => {
    const { fetchFn, calls } = countingFetch(429);

    const error = await executeWithRetry(
      { ...baseConfig, maxRetries: 2 },
      {
        url: "https://api.example.com/entities",
        fetchOptions: { method: "POST" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
      }
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data?.httpStatus).toBe(429);
    expect(calls()).toBe(1);
  });

  it("re-sends a POST after a 429 the isPlatformThrottle hook confirms", async () => {
    const { fetchFn, calls } = countingFetch(429);
    const seen: Array<[number, string]> = [];

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/entities",
        fetchOptions: { method: "POST" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        isPlatformThrottle: (status, body) => {
          seen.push([status, body]);
          return true;
        },
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
    expect(seen).toEqual([[429, "upstream error"]]);
  });

  it("does NOT re-send a POST when the isPlatformThrottle hook rejects the 429", async () => {
    const { fetchFn, calls } = countingFetch(429);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 2 },
        {
          url: "https://api.example.com/entities",
          fetchOptions: { method: "POST" },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isPlatformThrottle: () => false,
        }
      )
    ).rejects.toThrow();
    expect(calls()).toBe(1);
  });

  it("the hook never makes a POST re-sendable after a 5xx", async () => {
    const { fetchFn, calls } = countingFetch(503);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 2 },
        {
          url: "https://api.example.com/entities",
          fetchOptions: { method: "POST" },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isPlatformThrottle: () => true,
        }
      )
    ).rejects.toThrow();
    expect(calls()).toBe(1);
  });

  it("re-sends a readOnly POST after a 429 and after a 5xx, like a GET, without marking it", async () => {
    for (const status of [429, 503]) {
      const { fetchFn, calls } = countingFetch(status);

      const result = await executeWithRetry(
        { ...baseConfig, maxRetries: 1 },
        {
          url: "https://api.example.com/search",
          fetchOptions: { method: "POST", body: "{}" },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          readOnly: true,
        }
      );

      expect(result).toEqual({ success: true });
      expect(calls()).toBe(2);
    }
  });

  it("a readOnly POST that keeps failing ends without earlierAttemptMayHaveApplied", async () => {
    const fetchFn: FetchWithTimeoutFn = async () => new Response("bad", { status: 503 });
    const error = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/search",
        fetchOptions: { method: "POST", body: "{}" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        readOnly: true,
      }
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data?.earlierAttemptMayHaveApplied).toBeUndefined();
  });

  it("still re-sends a PUT after a 429 without any hook", async () => {
    const { fetchFn, calls } = countingFetch(429);

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/entities/1",
        fetchOptions: { method: "PUT", body: "{}" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
  });

  it("retries a GET on 5xx (read re-send is harmless)", async () => {
    const { fetchFn, calls } = countingFetch(500);

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/entities/1",
        logger,
        getHeaders: async () => ({}),
        fetchFn,
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
  });

  it("retries a PATCH on 5xx (absolute-value updateMask writes are value-idempotent)", async () => {
    const { fetchFn, calls } = countingFetch(502);

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/entities/1",
        fetchOptions: { method: "PATCH", body: JSON.stringify({ status: "PAUSED" }) },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
  });

  // Sweep 2026-07-25, 05-F3. This previously asserted that a method-agnostic
  // `isRetryable` override opts a POST back into 5xx retry, and treated that as
  // the intended escape hatch for GraphQL reads. It is also exactly how three
  // clients (amazon-dsp, meta, pinterest) silently defeated the POST exclusion
  // for CREATES — a 502/504 seen by the client can arrive after the platform
  // committed the write, so up to four identical live orders. An override
  // decides the error CLASS; it must not be able to decide re-send safety by
  // omission.
  it("a custom isRetryable override does NOT opt a POST back into 5xx retry", async () => {
    const { fetchFn, calls } = countingFetch(503);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 1 },
        {
          url: "https://api.example.com/graphql",
          fetchOptions: { method: "POST", body: JSON.stringify({ query: "{ __typename }" }) },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isRetryable: (status) => status === 429 || status >= 500,
        }
      )
    ).rejects.toThrow();

    expect(calls()).toBe(1);
  });

  it("retryNonIdempotent is the explicit opt-in for a POST that is safe to re-send", async () => {
    // The replacement escape hatch: it names what it is doing, so a create can
    // no longer inherit it from a rate-limit-code helper.
    const { fetchFn, calls } = countingFetch(503);

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/graphql",
        fetchOptions: { method: "POST", body: JSON.stringify({ query: "{ __typename }" }) },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        isRetryable: (status) => status === 429 || status >= 500,
        retryNonIdempotent: true,
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
  });

  it("an override still cannot make a NON-retryable status retryable for a POST", async () => {
    // Both questions must pass: transient AND safe to re-send.
    const { fetchFn, calls } = countingFetch(500);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 2 },
        {
          url: "https://api.example.com/campaigns",
          fetchOptions: { method: "POST", body: "{}" },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isRetryable: () => true,
        }
      )
    ).rejects.toThrow();

    expect(calls()).toBe(1);
  });

  it("a confirmed 429 still retries a POST under an override", async () => {
    const { fetchFn, calls } = countingFetch(429);

    const result = await executeWithRetry(
      { ...baseConfig, maxRetries: 1 },
      {
        url: "https://api.example.com/campaigns",
        fetchOptions: { method: "POST", body: "{}" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        isRetryable: (status) => status === 429 || status >= 500,
        isPlatformThrottle: () => true,
      }
    );

    expect(result).toEqual({ success: true });
    expect(calls()).toBe(2);
  });

  it("an override can still SUPPRESS a retry the default would allow", async () => {
    // Composition is an AND, so the override retains full veto power — it just
    // cannot grant re-send safety it does not have.
    const { fetchFn, calls } = countingFetch(503);

    await expect(
      executeWithRetry(
        { ...baseConfig, maxRetries: 2 },
        {
          url: "https://api.example.com/campaigns/1",
          fetchOptions: { method: "PUT", body: "{}" },
          logger,
          getHeaders: async () => ({}),
          fetchFn,
          isRetryable: () => false,
        }
      )
    ).rejects.toThrow();

    expect(calls()).toBe(1);
  });
});

describe("executeWithRetry — earlier attempt may have applied", () => {
  const seq = (...statuses: number[]): FetchWithTimeoutFn => {
    let i = 0;
    return async () => new Response("{}", { status: statuses[Math.min(i++, statuses.length - 1)] });
  };
  const run = (method: string, fetchFn: FetchWithTimeoutFn) =>
    executeWithRetry(
      { ...baseConfig, maxRetries: 2 },
      {
        url: "https://api.example.com/x",
        fetchOptions: { method },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
      }
    ).catch((e: McpError) => e);

  it("marks a 404 that follows a 503 on a re-sent DELETE", async () => {
    const e = (await run("DELETE", seq(503, 404))) as McpError;
    expect(e.data).toMatchObject({
      httpStatus: 404,
      earlierAttemptMayHaveApplied: true,
      earlierAttemptStatus: 503,
    });
  });

  it("does not mark a 404 on a first attempt or a read", async () => {
    expect(((await run("DELETE", seq(404))) as McpError).data).not.toHaveProperty(
      "earlierAttemptMayHaveApplied"
    );
    expect(((await run("GET", seq(503, 404))) as McpError).data).not.toHaveProperty(
      "earlierAttemptMayHaveApplied"
    );
  });

  // #493: an unconfirmed 429 (a proxy's, a redirect target's) does not show the
  // first attempt never ran, so the re-send is marked like any ambiguous answer.
  it("marks a write re-sent after a 429 that no hook confirms", async () => {
    expect(((await run("DELETE", seq(429, 404))) as McpError).data).toMatchObject({
      earlierAttemptMayHaveApplied: true,
      earlierAttemptStatus: 429,
    });
    expect(((await run("PUT", seq(429, 429))) as McpError).data).toMatchObject({
      httpStatus: 429,
      earlierAttemptMayHaveApplied: true,
    });
  });

  const runWith = (
    method: string,
    fetchFn: FetchWithTimeoutFn,
    hook: (status: number, body: string, response: Response) => boolean
  ) =>
    executeWithRetry(
      { ...baseConfig, maxRetries: 2 },
      {
        url: "https://api.example.com/x",
        fetchOptions: { method },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        isRejectedWithoutProcessing: hook,
      }
    ).catch((e: McpError) => e);

  it("does not mark a write re-sent after a 429 the isRejectedWithoutProcessing hook confirms", async () => {
    const e = (await runWith("PUT", seq(429, 429), () => true)) as McpError;
    expect(e.data).toMatchObject({ httpStatus: 429 });
    expect(e.data).not.toHaveProperty("earlierAttemptMayHaveApplied");
  });

  it("marks the re-send when only the later 429 is confirmed (unconfirmed, then confirmed)", async () => {
    let calls = 0;
    const e = (await runWith("PUT", seq(429, 429), () => ++calls > 1)) as McpError;
    expect(e.data).toMatchObject({ earlierAttemptMayHaveApplied: true, earlierAttemptStatus: 429 });
  });

  it("passes the Response to the hook, and records a redirect on the error", async () => {
    const seen: Response[] = [];
    const redirected: FetchWithTimeoutFn = async () => {
      const r = new Response("{}", { status: 429 });
      Object.defineProperty(r, "redirected", { value: true });
      Object.defineProperty(r, "url", {
        value: "https://elsewhere.example/signed/path?sig=s3cretSig&token=s3cret",
      });
      return r;
    };
    const e = (await runWith("PUT", redirected, (_s, _b, r) => {
      seen.push(r);
      return false;
    })) as McpError;
    expect(seen[0]?.redirected).toBe(true);
    expect(e.data).toMatchObject({
      url: "https://api.example.com/x",
      responseRedirected: true,
      earlierAttemptMayHaveApplied: true,
    });
    // Only the origin of the final URL is kept: its path and query can carry a
    // signature that `redactUrl` leaves intact, and this data reaches tool
    // responses and failure logs.
    expect((e.data as Record<string, unknown>).responseOrigin).toBe("https://elsewhere.example");
    expect(e.data).not.toHaveProperty("responseUrl");
    const serialized = JSON.stringify(e.data);
    for (const leaked of ["s3cretSig", "s3cret", "sig=", "/signed/path"]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("records no response origin when the final URL is empty or opaque", async () => {
    for (const finalUrl of ["", "data:text/plain,x"]) {
      const fetchFn: FetchWithTimeoutFn = async () => {
        const r = new Response("{}", { status: 429 });
        Object.defineProperty(r, "url", { value: finalUrl });
        return r;
      };
      const e = (await runWith("PUT", fetchFn, () => false)) as McpError;
      expect(e.data).not.toHaveProperty("responseOrigin");
      expect(e.data).not.toHaveProperty("responseUrl");
    }
  });
});

describe("executeWithRetry — a retried envelope error marked rejected without processing (#493)", () => {
  // A 2xx envelope error the validator marks retryable: TikTok's throttle codes.
  const envelopeSeq = (...codes: number[]): FetchWithTimeoutFn => {
    let i = 0;
    return async () =>
      new Response(JSON.stringify({ code: codes[Math.min(i++, codes.length - 1)] }), {
        status: 200,
      });
  };
  const run = (fetchFn: FetchWithTimeoutFn, markThrottle: boolean) =>
    executeWithRetry(
      { ...baseConfig, maxRetries: 2 },
      {
        url: "https://api.example.com/x",
        fetchOptions: { method: "POST" },
        logger,
        getHeaders: async () => ({}),
        fetchFn,
        validateResponseBody: (body) => {
          const code = (body as { code: number }).code;
          if (code === 0) return body;
          const throttle = code === 40100;
          throw new McpError(-32000, `code ${code}`, {
            httpStatus: 200,
            code,
            retryable: throttle,
            ...(throttle && markThrottle ? { [REJECTED_WITHOUT_PROCESSING]: true } : {}),
          });
        },
      }
    ).catch((e: McpError) => e);

  it("does not mark a write re-sent after an envelope error marked rejected without processing", async () => {
    const e = (await run(envelopeSeq(40100, 40100, 40105), true)) as McpError;
    expect(e.data).toMatchObject({ code: 40105 });
    expect(e.data).not.toHaveProperty("earlierAttemptMayHaveApplied");
  });

  it("still marks a write re-sent after a retryable envelope error without the marker", async () => {
    const e = (await run(envelopeSeq(40100, 40105), false)) as McpError;
    expect(e.data).toMatchObject({
      code: 40105,
      earlierAttemptMayHaveApplied: true,
      earlierAttemptStatus: 200,
    });
  });
});
