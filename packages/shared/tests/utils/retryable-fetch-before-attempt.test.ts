// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import pino from "pino";
import { executeWithRetry } from "../../src/utils/http/retryable-fetch.js";
import type { FetchWithTimeoutFn } from "../../src/utils/http/retryable-fetch.js";

const logger = pino({ level: "silent" });
const config = { maxRetries: 2, initialBackoffMs: 1, maxBackoffMs: 1, platformName: "Test" };

describe("executeWithRetry beforeAttempt (#503)", () => {
  it("runs before every attempt, re-sends included", async () => {
    const order: string[] = [];
    let n = 0;
    const fetchFn: FetchWithTimeoutFn = async () => {
      order.push(`fetch${n}`);
      return n++ === 0 ? new Response("", { status: 503 }) : new Response("{}", { status: 200 });
    };
    await executeWithRetry(config, {
      url: "https://api.example.com/x",
      logger,
      fetchFn,
      getHeaders: async () => ({}),
      beforeAttempt: async (attempt) => {
        order.push(`check${attempt}`);
      },
    });
    expect(order).toEqual(["check0", "fetch0", "check1", "fetch1"]);
  });

  it("stops the call before any request when it throws", async () => {
    let fetched = 0;
    const refusal = new Error("quota");
    await expect(
      executeWithRetry(config, {
        url: "https://api.example.com/x",
        fetchOptions: { method: "POST", body: "{}" },
        logger,
        fetchFn: async () => {
          fetched++;
          return new Response("{}", { status: 200 });
        },
        getHeaders: async () => ({}),
        beforeAttempt: async () => {
          throw refusal;
        },
      })
    ).rejects.toBe(refusal);
    expect(fetched).toBe(0);
  });
});
