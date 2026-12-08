// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import {
  AUTH_REFRESH_ALLOWANCE_MS,
  WRITE_UPSTREAM_CALLS,
  describeWriteDuration,
} from "../../src/utils/transport/write-duration.js";
import { buildOperationalEnvelope } from "../../src/utils/transport/operational-envelope.js";
import { createPlatformRateLimiter, RateLimiter } from "../../src/utils/http/rate-limiter.js";
import { applyRequiredWaitJitter } from "../../src/utils/http/retryable-fetch.js";

const cfg = { timeoutMs: 30_000, maxRetries: 3, maxBackoffMs: 10_000 };

/** Longest sleep: a platform-named wait at the cap, jittered up the full 20%. */
const sleep = (cap: number) => applyRequiredWaitJitter(cap, () => 1);

describe("describeWriteDuration", () => {
  it("derives the bound from the config and the live limiter's queue wait", () => {
    const limiter = createPlatformRateLimiter("x", 10); // two windows = 120 000 ms
    const wd = describeWriteDuration({ retryConfig: cfg, rateLimiter: limiter });
    const perCall = 120_000 + 4 * 30_000 + 3 * sleep(10_000);
    expect(wd.maxQueueWaitMs).toBe(120_000);
    expect(wd.maxAttempts).toBe(4);
    expect(wd.perAttemptTimeoutMs).toBe(30_000);
    expect(wd.maxBackoffWaitMs).toBe(3 * 12_000);
    expect(wd.upstreamCallsPerWrite).toBe(WRITE_UPSTREAM_CALLS);
    expect(wd.worstCaseMs).toBe(AUTH_REFRESH_ALLOWANCE_MS + WRITE_UPSTREAM_CALLS * perCall);
    expect(wd.worstCaseExcludingQueueMs).toBe(
      AUTH_REFRESH_ALLOWANCE_MS + WRITE_UPSTREAM_CALLS * (perCall - 120_000)
    );
    expect(wd.reason).toBeNull();
  });

  it("follows maxWaitMs when the limiter is configured with another", () => {
    const limiter = new RateLimiter();
    limiter.configure("p:*", 5, 60_000, { maxWaitMs: 5_000 });
    const wd = describeWriteDuration({ retryConfig: cfg, rateLimiter: limiter });
    expect(wd.maxQueueWaitMs).toBe(5_000);
  });

  it("uses no queue wait for a server with no limiter", () => {
    const wd = describeWriteDuration({ retryConfig: cfg });
    expect(wd.maxQueueWaitMs).toBe(0);
    expect(wd.worstCaseMs).toBe(wd.worstCaseExcludingQueueMs);
  });

  it("charges only the write with a slower timeout, and the extra reads", () => {
    const base = describeWriteDuration({ retryConfig: { ...cfg, timeoutMs: 10_000 } });
    const slow = describeWriteDuration({
      retryConfig: { ...cfg, timeoutMs: 10_000 },
      slowestWriteTimeoutMs: 120_000,
      extraReads: [{ timeoutMs: 5_000, maxRetries: 1, maxBackoffMs: 2_000 }],
    });
    expect(slow.perAttemptTimeoutMs).toBe(120_000);
    expect(slow.worstCaseMs! - base.worstCaseMs!).toBe(
      4 * (120_000 - 10_000) + (2 * 5_000 + sleep(2_000))
    );
  });

  it("never understates: a slower write timeout below the default changes nothing", () => {
    const wd = describeWriteDuration({ retryConfig: cfg, slowestWriteTimeoutMs: 1_000 });
    expect(wd.perAttemptTimeoutMs).toBe(30_000);
  });

  it("publishes null with a reason when the config is incomplete", () => {
    for (const retryConfig of [undefined, { timeoutMs: 30_000, maxRetries: 3 }]) {
      const wd = describeWriteDuration({ retryConfig: retryConfig as never });
      expect(wd.worstCaseMs).toBeNull();
      expect(wd.maxAttempts).toBeNull();
      expect(wd.reason).toEqual(expect.any(String));
    }
  });

  it("publishes null with the server's reason for a server without write tools", () => {
    const wd = describeWriteDuration({ retryConfig: cfg, unboundedReason: "no write tools" });
    expect(wd.worstCaseMs).toBeNull();
    expect(wd.reason).toBe("no write tools");
  });

  it("names what the number does not cover", () => {
    const wd = describeWriteDuration({ retryConfig: cfg });
    const text = wd.notCovered.join(" ");
    expect(text).toMatch(/bulk/);
    expect(text).toMatch(/upload/);
    expect(text).toMatch(/poll/);
  });
});

describe("the envelope carries it", () => {
  it("builds writeDuration from the same limiter as rateLimit", () => {
    const rateLimiter = createPlatformRateLimiter("x", 10);
    const env = buildOperationalEnvelope({
      rateLimiter,
      interactionLogMode: "stdout",
      terminalOperations: [],
      writeDuration: { retryConfig: cfg },
    });
    expect(env.writeDuration.maxQueueWaitMs).toBe(env.rateLimit!.maxQueueWaitMs);
    expect(env.writeDuration.worstCaseMs).toEqual(expect.any(Number));
  });

  it("publishes null, never a guess, when the server passes no write config", () => {
    const env = buildOperationalEnvelope({ interactionLogMode: "stdout", terminalOperations: [] });
    expect(env.writeDuration.worstCaseMs).toBeNull();
    expect(env.writeDuration.reason).toEqual(expect.any(String));
  });
});
