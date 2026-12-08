// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The per-call time budget (`cesteral/timeBudgetMs`, governance-layer#3689):
 * how the key is read, and what the shared layer does once it is set. The clock
 * is a plain number the test moves; sleeps that would happen are never reached,
 * because the stop comes first.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import pino from "pino";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { JsonRpcErrorCode, McpError } from "../../src/utils/mcp-errors.js";
import {
  DEADLINE_AFTER_DISPATCH,
  DEADLINE_BEFORE_DISPATCH,
  TIME_BUDGET_MAX_MS,
  TIME_BUDGET_META_KEY,
  TIME_BUDGET_MIN_ATTEMPT_MS,
  awaitWithinBudget,
  currentRemainingBudgetMs,
  getTimeBudget,
  isTimeBudgetStop,
  parseTimeBudgetMs,
  readTimeBudgetMs,
  startTimeBudget,
  type TimeBudget,
} from "../../src/utils/http/time-budget.js";
import { executeWithRetry } from "../../src/utils/http/retryable-fetch.js";
import type { FetchWithTimeoutFn } from "../../src/utils/http/retryable-fetch.js";
import { fetchWithTimeout } from "../../src/utils/http/fetch-with-timeout.js";
import { RateLimiter } from "../../src/utils/http/rate-limiter.js";
import { pollUntilComplete, ReportTimeoutError } from "../../src/utils/reporting/report-polling.js";
import { executeBulkConcurrent } from "../../src/utils/mcp/bulk-executor.js";
import {
  classifyUpstreamWriteError,
  attachWriteFailureOutcome,
} from "../../src/utils/mcp/write-outcome.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../../src/utils/observability/request-context.js";
import {
  registerToolsFromDefinitions,
  type ToolDefinitionForFactory,
} from "../../src/utils/mcp/tool-handler-factory.js";
import { extractZodShape } from "../../src/utils/mcp/zod-helpers.js";
import { NO_UNTRUSTED_CONTENT } from "../../src/utils/mcp/untrusted-content.js";

const logger = pino({ level: "silent" });
const noop = () => ({}) as Record<string, string>;

/** A budget on a clock the test controls. */
function withBudget<T>(
  budgetMs: number,
  fn: (clock: { advance(ms: number): void }, budget: TimeBudget) => Promise<T>
): Promise<T> {
  let now = 1_000;
  const budget = startTimeBudget(budgetMs, now, () => now);
  const ctx = { ...createRequestContext("test"), timeBudget: budget };
  return runWithRequestContext(ctx, () => fn({ advance: (ms) => void (now += ms) }, budget));
}

function answer(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

const config = {
  platformName: "Probe",
  maxRetries: 3,
  initialBackoffMs: 1000,
  maxBackoffMs: 1000,
  timeoutMs: 10_000,
};

describe("reading the budget", () => {
  it("accepts a whole number of ms from 1 to the cap", () => {
    expect(parseTimeBudgetMs(1)).toBe(1);
    expect(parseTimeBudgetMs(120_000)).toBe(120_000);
    expect(parseTimeBudgetMs(TIME_BUDGET_MAX_MS)).toBe(TIME_BUDGET_MAX_MS);
  });

  it("ignores anything else", () => {
    for (const bad of [
      0,
      -5,
      1.5,
      NaN,
      Infinity,
      TIME_BUDGET_MAX_MS + 1,
      "120000",
      null,
      {},
      true,
    ]) {
      expect(parseTimeBudgetMs(bad), String(bad)).toBeUndefined();
    }
  });

  it("reads it from params._meta under the key", () => {
    expect(TIME_BUDGET_META_KEY).toBe("cesteral/timeBudgetMs");
    expect(readTimeBudgetMs({ [TIME_BUDGET_META_KEY]: 5000 })).toBe(5000);
    expect(readTimeBudgetMs({ [TIME_BUDGET_META_KEY]: "5000" })).toBeUndefined();
    expect(readTimeBudgetMs(undefined)).toBeUndefined();
    expect(readTimeBudgetMs({})).toBeUndefined();
  });
});

describe("executeWithRetry under a budget", () => {
  it("clamps each attempt's timeout to the time left", async () => {
    const timeouts: number[] = [];
    const fetchFn: FetchWithTimeoutFn = async (_u, timeoutMs) => {
      timeouts.push(timeoutMs);
      return answer(200, { ok: true });
    };
    await withBudget(6_000, async (clock) => {
      clock.advance(1_000);
      await executeWithRetry(config, {
        url: "https://x.test/a",
        logger,
        getHeaders: async () => noop(),
        fetchFn,
      });
    });
    expect(timeouts).toEqual([5_000]);
  });

  it("leaves the timeout alone with no budget", async () => {
    const timeouts: number[] = [];
    const fetchFn: FetchWithTimeoutFn = async (_u, timeoutMs) => {
      timeouts.push(timeoutMs);
      return answer(200, { ok: true });
    };
    await executeWithRetry(config, {
      url: "https://x.test/a",
      logger,
      getHeaders: async () => noop(),
      fetchFn,
    });
    expect(timeouts).toEqual([10_000]);
  });

  it("stops before the first request of a write with too little time: before_dispatch, nothing sent", async () => {
    const fetchFn = vi.fn<FetchWithTimeoutFn>();
    const error = await withBudget(TIME_BUDGET_MIN_ATTEMPT_MS - 1, () =>
      executeWithRetry(config, {
        url: "https://x.test/a",
        fetchOptions: { method: "PATCH", body: "{}" },
        logger,
        getHeaders: async () => noop(),
        fetchFn,
      }).catch((e: unknown) => e)
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(isTimeBudgetStop(error)).toBe(true);
    expect((error as McpError).code).toBe(JsonRpcErrorCode.DeadlineExceeded);
    expect((error as McpError).data?.reason).toBe(DEADLINE_BEFORE_DISPATCH);
    expect(classifyUpstreamWriteError(error)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("does not sleep a backoff past the deadline: stops after one request, unknown", async () => {
    const fetchFn = vi.fn<FetchWithTimeoutFn>(async () => answer(503, { error: "down" }));
    const error = await withBudget(2_500, (clock) =>
      executeWithRetry(config, {
        url: "https://x.test/a",
        fetchOptions: { method: "PUT", body: "{}" },
        logger,
        getHeaders: async () => noop(),
        fetchFn: async (...args) => {
          clock.advance(100);
          return fetchFn(...args);
        },
      }).catch((e: unknown) => e)
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((error as McpError).data?.reason).toBe(DEADLINE_AFTER_DISPATCH);
    expect((error as McpError).data?.lastHttpStatus).toBe(503);
    // `httpStatus` is left off on purpose: the stop is not an upstream answer.
    expect((error as McpError).data?.httpStatus).toBeUndefined();
    expect(classifyUpstreamWriteError(error)).toMatchObject({ state: "unknown" });
  });

  it("retries as before when the backoff fits", async () => {
    let calls = 0;
    const fetchFn: FetchWithTimeoutFn = async () =>
      ++calls === 1 ? answer(503) : answer(200, { ok: 1 });
    const result = await withBudget(60_000, () =>
      executeWithRetry(
        { ...config, initialBackoffMs: 1, maxBackoffMs: 1 },
        {
          url: "https://x.test/a",
          logger,
          getHeaders: async () => noop(),
          fetchFn,
        }
      )
    );
    expect(result).toEqual({ ok: 1 });
    expect(calls).toBe(2);
  });

  it("skips a read made after a write may have left when it would eat the answer's time", async () => {
    const fetchFn = vi.fn<FetchWithTimeoutFn>(async () => answer(200, {}));
    const error = await withBudget(3_000, async (_c, budget) => {
      budget.writeMayHaveLeft = true;
      return executeWithRetry(config, {
        url: "https://x.test/read?access_token=SECRET",
        logger,
        getHeaders: async () => noop(),
        fetchFn,
      }).catch((e: unknown) => e);
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(isTimeBudgetStop(error)).toBe(true);
  });

  it("records a skipped read on the budget, redacted, without touching the write's answer", async () => {
    await withBudget(3_000, async (_c, budget) => {
      budget.writeMayHaveLeft = true;
      await executeWithRetry(config, {
        url: "https://x.test/read?access_token=SECRET",
        logger,
        getHeaders: async () => noop(),
        fetchFn: async () => answer(200),
      }).catch(() => undefined);
      expect(budget.skippedReads).toHaveLength(1);
      expect(JSON.stringify(budget.skippedReads)).not.toContain("SECRET");
      expect(budget.skippedReads[0]?.method).toBe("GET");
    });
  });

  it("bounds the wait for a token refresh without cancelling the refresh", async () => {
    let finish!: (h: Record<string, string>) => void;
    const refresh = new Promise<Record<string, string>>((r) => (finish = r));
    const fetchFn = vi.fn<FetchWithTimeoutFn>();
    vi.useFakeTimers();
    try {
      const run = withBudget(4_000, async (clock) => {
        const p = executeWithRetry(config, {
          url: "https://x.test/a",
          fetchOptions: { method: "POST", body: "{}" },
          logger,
          getHeaders: () => refresh,
          fetchFn,
        }).catch((e: unknown) => e);
        clock.advance(2_100);
        await vi.advanceTimersByTimeAsync(2_100);
        return p;
      });
      const error = await run;
      expect(isTimeBudgetStop(error)).toBe(true);
      expect((error as McpError).data).toMatchObject({
        stage: "token",
        reason: DEADLINE_BEFORE_DISPATCH,
      });
      // The refresh is still pending for other callers, and a late failure of it is not unhandled.
      finish({});
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("awaitWithinBudget is the identity with no budget", async () => {
    await expect(awaitWithinBudget(Promise.resolve(7))).resolves.toBe(7);
  });
});

describe("fetchWithTimeout under a budget", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("clamps its timeout and refuses to start with too little time", async () => {
    const seen: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => {
        seen.push(init.signal as AbortSignal);
        return answer(200);
      })
    );
    await withBudget(5_000, async () => {
      await fetchWithTimeout("https://x.test/a", 60_000);
    });
    expect(seen).toHaveLength(1);

    const stop = await withBudget(1_000, () =>
      fetchWithTimeout("https://x.test/a", 60_000, undefined, { method: "POST" }).catch(
        (e: unknown) => e
      )
    );
    expect(isTimeBudgetStop(stop)).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("marks a write dispatched only when it begins, so a later stop is after_dispatch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200))
    );
    await withBudget(60_000, async (_c, budget) => {
      await fetchWithTimeout("https://x.test/a", 1_000);
      expect(budget.writeMayHaveLeft).toBe(false);
      await fetchWithTimeout("https://x.test/a", 1_000, undefined, { method: "PUT" });
      expect(budget.writeMayHaveLeft).toBe(true);
    });
  });
});

describe("RateLimiter under a budget", () => {
  it("refuses a queue wait that would cross the deadline, reserving nothing", async () => {
    const limiter = new RateLimiter();
    limiter.configure("probe:*", 1, 60_000, { maxWaitMs: 120_000 });
    try {
      await limiter.consume("probe:a");
      const error = await withBudget(30_000, () =>
        limiter.consume("probe:a").catch((e: unknown) => e)
      );
      expect(isTimeBudgetStop(error)).toBe(true);
      expect((error as McpError).data?.stage).toBe("rate_limiter");
      expect((error as McpError).data?.reason).toBe(DEADLINE_BEFORE_DISPATCH);
      // Nothing was reserved by the refused call: the next caller is admitted 60 s out, not 120 s.
      expect(limiter.projectAdmissions("probe:a", [1]).admissionOffsetsMs[0]).toBeLessThanOrEqual(
        60_000
      );
    } finally {
      limiter.destroy();
    }
  });

  it("queues as before when the wait fits, and with no budget", async () => {
    const limiter = new RateLimiter();
    limiter.configure("probe:*", 100, 60_000, { maxWaitMs: 1_000 });
    try {
      await limiter.consume("probe:a");
      await withBudget(60_000, () => limiter.consume("probe:a"));
    } finally {
      limiter.destroy();
    }
  });
});

describe("pollUntilComplete under a budget", () => {
  it("stops at the deadline with a ReportTimeoutError that says after_dispatch", async () => {
    const fetchStatus = vi.fn(async () => ({ done: false }));
    const error = await withBudget(5_000, (clock) =>
      pollUntilComplete({
        fetchStatus: async () => {
          clock.advance(1_000);
          return fetchStatus();
        },
        isComplete: (s) => s.done,
        initialDelayMs: 1_500,
        maxAttempts: 50,
      }).catch((e: unknown) => e)
    );
    expect(error).toBeInstanceOf(ReportTimeoutError);
    expect((error as McpError).code).toBe(JsonRpcErrorCode.DeadlineExceeded);
    expect((error as McpError).data?.reason).toBe(DEADLINE_AFTER_DISPATCH);
    expect(fetchStatus.mock.calls.length).toBeLessThan(5);
  });
});

describe("pollUntilComplete when a status request is stopped", () => {
  it("turns the stop into the poll's own timeout, so the caller still answers with its id", async () => {
    const error = await withBudget(3_000, async (_c, budget) => {
      budget.writeMayHaveLeft = true;
      return pollUntilComplete({
        fetchStatus: () =>
          fetchWithTimeout("https://x.test/status", 30_000).then(() => ({ done: false })),
        isComplete: (s: { done: boolean }) => s.done,
        initialDelayMs: 1,
      }).catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(ReportTimeoutError);
    expect((error as McpError).data?.reason).toBe(DEADLINE_AFTER_DISPATCH);
  });
});

describe("bulk rows", () => {
  it("track on their own whether a write left: a row stopped before its request is refused", async () => {
    const outcomes = await withBudget(60_000, async (clock, budget) => {
      const results = await executeBulkConcurrent(
        ["writer", "stopped"],
        async (item) => {
          if (item === "writer") {
            await fetchWithTimeoutStub();
            return "ok";
          }
          clock.advance(59_000);
          await Promise.resolve();
          await fetchWithTimeoutStub();
          return "never";
        },
        {
          concurrency: 2,
          classifyFailure: (error) =>
            classifyUpstreamWriteError(error).state === "refused" ? "refused" : "unknown",
        }
      );
      // The batch is marked once it is done, because a row did write.
      expect(budget.writeMayHaveLeft).toBe(true);
      return results.map((r) => r.outcome);
    });
    expect(outcomes).toEqual(["applied", "refused"]);
  });
});

async function fetchWithTimeoutStub(): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer(200))
  );
  try {
    await fetchWithTimeout("https://x.test/a", 1_000, undefined, { method: "POST" });
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("classifier", () => {
  it("never reads a deadline stop as applied, and refuses only before dispatch", () => {
    let now = 0;
    const budget = startTimeBudget(1_000, 0, () => now);
    const before = new McpError(
      JsonRpcErrorCode.DeadlineExceeded,
      `${DEADLINE_BEFORE_DISPATCH}: x`,
      {
        reason: DEADLINE_BEFORE_DISPATCH,
      }
    );
    const after = new McpError(JsonRpcErrorCode.DeadlineExceeded, `${DEADLINE_AFTER_DISPATCH}: x`, {
      reason: DEADLINE_AFTER_DISPATCH,
    });
    void budget;
    void now;
    expect(classifyUpstreamWriteError(before).state).toBe("refused");
    expect(classifyUpstreamWriteError(after).state).toBe("unknown");
    expect(attachWriteFailureOutcome(before, { dispatched: true })).toBe(before);
  });
});

describe("the handler factory reads the key from params._meta, on the 2026-07-28 era too", () => {
  it("starts a budget from the request's _meta and none without it", async () => {
    const seen: Array<number | undefined> = [];
    const tool: ToolDefinitionForFactory = {
      name: "probe_budget",
      title: "Probe",
      description: "reads the budget",
      untrustedContent: NO_UNTRUSTED_CONTENT,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      logic: async () => {
        seen.push(currentRemainingBudgetMs());
        return { hasBudget: getTimeBudget() !== undefined };
      },
    };
    const build = () => {
      const server = new McpServer({ name: "probe", version: "0.0.0" }, { capabilities: {} });
      registerToolsFromDefinitions({
        server: server as never,
        tools: [tool],
        logger,
        sessionId: "s",
        transformSchema: (s) => extractZodShape(s),
        createRequestContext: ({ operation }) => ({
          requestId: "r",
          timestamp: new Date().toISOString(),
          operation,
        }),
        governanceEnv: {},
      });
      return server;
    };
    const handler = createMcpHandler(() => build());
    const call = async (meta: Record<string, unknown>) => {
      const res = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-method": "tools/call",
            "mcp-name": "probe_budget",
            "mcp-protocol-version": "2026-07-28",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "probe_budget",
              arguments: {},
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "c", version: "0.0.0" },
                "io.modelcontextprotocol/clientCapabilities": {},
                ...meta,
              },
            },
          }),
        })
      );
      return (await res.json()) as { result?: unknown; error?: unknown };
    };

    const withKey = await call({ [TIME_BUDGET_META_KEY]: 90_000 });
    expect(withKey.error).toBeUndefined();
    await call({});
    await call({ [TIME_BUDGET_META_KEY]: -3 });
    expect(seen[0]).toBeGreaterThan(80_000);
    expect(seen[0]).toBeLessThanOrEqual(90_000);
    expect(seen[1]).toBeUndefined();
    expect(seen[2]).toBeUndefined();
  });
});
