// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The `notDispatched` marker (#503): a local check that stopped a request before
 * it left makes the write `refused`, but only when no request that could write
 * was sent since the write began.
 */

import { describe, expect, it } from "vitest";
import {
  JsonRpcErrorCode,
  McpError,
  NOT_DISPATCHED,
  bulkRowOutcomeOfFailure,
  classifyUpstreamWriteError,
  markUpstreamRecords,
} from "../../src/index.js";
import { runWithRequestContext } from "../../src/utils/observability/request-context.js";
import {
  MAX_RECORDED_UPSTREAM_REQUESTS,
  recordUpstreamRequest,
} from "../../src/utils/observability/http-request-recorder.js";

const held = () =>
  new McpError(JsonRpcErrorCode.RateLimited, "Endpoint held; the request was not sent.", {
    [NOT_DISPATCHED]: true,
    retryAfterMs: 1_000,
  });
const record = (method: string) =>
  recordUpstreamRequest({
    method,
    url: "https://api.example.com/x",
    status: 200,
    durationMs: 1,
    attempt: 0,
  } as any);
const inToolCall = <T>(fn: () => T): T => runWithRequestContext({ requestId: "r1" } as any, fn);

describe("classifyUpstreamWriteError with notDispatched", () => {
  it("is refused before dispatch when nothing was sent", () => {
    expect(classifyUpstreamWriteError(held())).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch", message: expect.stringMatching(/not sent/) },
    });
  });

  it("is refused when only reads were sent since the write began", () => {
    const outcome = inToolCall(() => {
      record("POST"); // before the write's mark: not the write's
      const since = markUpstreamRecords();
      record("GET");
      return classifyUpstreamWriteError(held(), { sinceRecord: since });
    });
    expect(outcome.state).toBe("refused");
  });

  it("is unknown when a write request left before the marked one (a read after the write)", () => {
    const outcome = inToolCall(() => {
      const since = markUpstreamRecords();
      record("POST");
      return classifyUpstreamWriteError(held(), { sinceRecord: since });
    });
    expect(outcome.state).toBe("unknown");
  });

  it("is unknown when the recorder is full and may have dropped the write", () => {
    const outcome = inToolCall(() => {
      for (let i = 0; i < MAX_RECORDED_UPSTREAM_REQUESTS + 1; i++) record("GET");
      return classifyUpstreamWriteError(held(), { sinceRecord: 5 });
    });
    expect(outcome.state).toBe("unknown");
  });

  it("trusts the marker for a bulk row without reading the recorder", () => {
    const outcome = inToolCall(() => {
      record("POST"); // another row's write
      return bulkRowOutcomeOfFailure(held(), {
        dispatched: true,
        upstream: { trustNotDispatched: true },
      });
    });
    expect(outcome).toBe("refused");
  });

  it("leaves an error without the marker as before", () => {
    const plain = new McpError(JsonRpcErrorCode.RateLimited, "limited", { retryAfterMs: 1 });
    expect(classifyUpstreamWriteError(plain).state).toBe("unknown");
  });
});
