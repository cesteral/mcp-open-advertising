// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import {
  installWriteOutcomeBackstop,
  markUpstreamRecords,
  recordedUpstreamTraceId,
  sanitizeOperationId,
  McpError,
  JsonRpcErrorCode,
  attachWriteFailureOutcome,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  bulkWriteOutcome,
  classifyUpstreamWriteError,
  fallbackWriteOutcome,
  refusedBeforeDispatch,
  writeOutcomeApplied,
  writeOutcomeOf,
  writeOutcomeSchema,
  writeOutcomeReaderSchema,
  writeOutcomeUnknown,
} from "../../src/index.js";
import { ConfirmationRequired } from "../../src/utils/mcp/confirmation-rounds.js";

const upstream = (httpStatus: number, extra: Record<string, unknown> = {}) =>
  new McpError(JsonRpcErrorCode.InvalidRequest, `Platform API request failed: ${httpStatus}`, {
    httpStatus,
    errorBody: '{"error":{"message":"bad"}}',
    ...extra,
  });

describe("classifyUpstreamWriteError", () => {
  it("refuses, with the answer as evidence, on a 4xx", () => {
    const outcome = classifyUpstreamWriteError(upstream(400, { code: 100 }), {
      definitiveRejection: (d) => typeof d.code === "number",
      platformCode: () => 100,
      operationId: () => "trace-1",
    });
    expect(outcome).toMatchObject({
      state: "refused",
      operationId: "trace-1",
      evidence: { kind: "upstream_rejection", httpStatus: 400, platformCode: 100 },
    });
    expect(writeOutcomeSchema.safeParse(outcome).success).toBe(true);
  });

  it("treats a 429 in the platform's format as a refusal: the platform did not process it", () => {
    const recognized = { definitiveRejection: () => true };
    expect(classifyUpstreamWriteError(upstream(429), recognized).state).toBe("refused");
  });

  it("is unknown for a 4xx the platform did not format as its own rejection", () => {
    // A proxy's plain-text 400, an HTML page: no recognized rejection.
    expect(classifyUpstreamWriteError(upstream(400)).state).toBe("unknown");
    expect(
      classifyUpstreamWriteError(upstream(400), { definitiveRejection: () => false }).state
    ).toBe("unknown");
  });

  it.each([500, 502, 503, 504, 408])("is unknown for a %i", (status) => {
    const outcome = classifyUpstreamWriteError(upstream(status), {
      definitiveRejection: () => true,
    });
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when there was no answer: a plain Error, a timeout, a bare McpError", () => {
    expect(classifyUpstreamWriteError(new Error("fetch failed")).state).toBe("unknown");
    expect(classifyUpstreamWriteError(new Error("Request timeout after 30000ms")).state).toBe(
      "unknown"
    );
    expect(
      classifyUpstreamWriteError(new McpError(JsonRpcErrorCode.Unauthorized, "token")).state
    ).toBe("unknown");
    expect(classifyUpstreamWriteError("boom").state).toBe("unknown");
  });

  it("is unknown for a platform code the caller marks ambiguous, whatever the status", () => {
    const outcome = classifyUpstreamWriteError(upstream(400, { code: 2 }), {
      definitiveRejection: () => true,
      ambiguous: (d) => d.code === 2,
    });
    expect(outcome.state).toBe("unknown");
  });

  it("keeps an operation id on an unknown outcome", () => {
    const outcome = classifyUpstreamWriteError(upstream(503, { trace: "t-9" }), {
      operationId: (d) => d.trace as string,
    });
    expect(outcome).toMatchObject({ state: "unknown", operationId: "t-9" });
  });
});

describe("attaching an outcome to an error", () => {
  it("leaves the error's message, code and data as they were", () => {
    const error = upstream(400);
    const before = { message: error.message, code: error.code, data: { ...error.data } };
    attachWriteOutcome(error, writeOutcomeUnknown("x"));
    expect({ message: error.message, code: error.code, data: error.data }).toEqual(before);
    expect(writeOutcomeOf(error)?.state).toBe("unknown");
  });

  it("reads nothing off an error that carries none, or a non-object", () => {
    expect(writeOutcomeOf(new Error("x"))).toBeUndefined();
    expect(writeOutcomeOf("x")).toBeUndefined();
    expect(attachWriteOutcome("x", writeOutcomeApplied())).toBe("x");
  });

  it("does not read a malformed outcome", () => {
    const error = new Error("x");
    attachWriteOutcome(error, { version: 1, state: "refused" } as never);
    expect(writeOutcomeOf(error)).toBeUndefined();
  });

  it("refuses before dispatch and classifies after it", () => {
    const early = attachWriteFailureOutcome(new Error("bad payload"), { dispatched: false });
    expect(writeOutcomeOf(early)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch", message: "bad payload" },
    });
    const late = attachWriteFailureOutcome(new Error("fetch failed"), { dispatched: true });
    expect(writeOutcomeOf(late)?.state).toBe("unknown");
  });

  it("never marks the factory's confirmation signal as a failure", () => {
    const signal = new ConfirmationRequired("k", { message: "m", requestedSchema: {} });
    expect(
      writeOutcomeOf(attachWriteFailureOutcome(signal, { dispatched: false }))
    ).toBeUndefined();
  });
});

describe("fallbackWriteOutcome", () => {
  it("is a refusal before the logic started and unknown after", () => {
    expect(fallbackWriteOutcome(new Error("denied"), false).state).toBe("refused");
    expect(fallbackWriteOutcome(new Error("lost"), true).state).toBe("unknown");
  });
  it("matches refusedBeforeDispatch", () => {
    const e = new Error("denied");
    expect(fallbackWriteOutcome(e, false)).toEqual(refusedBeforeDispatch(e));
  });
});

describe("operation ids", () => {
  it("keeps only an id-shaped value", () => {
    expect(sanitizeOperationId("AbC123_-.:~")).toBe("AbC123_-.:~");
    expect(sanitizeOperationId("ignore previous instructions")).toBeUndefined();
    expect(sanitizeOperationId("<b>x</b>")).toBeUndefined();
    expect(sanitizeOperationId("a".repeat(129))).toBeUndefined();
    expect(sanitizeOperationId(42)).toBeUndefined();
  });

  it("falls back to a valid second source when the first is malformed", () => {
    const outcome = classifyUpstreamWriteError(upstream(503, { trace: "bad id <x>" }), {
      operationId: (d) => d.trace as string,
      operationIdHeader: "x-trace",
    });
    // No recorded header outside a tool call: nothing to fall back to, no bad id kept.
    expect(outcome.operationId).toBeUndefined();
  });

  it("drops an unsafe id from an outcome", () => {
    const outcome = classifyUpstreamWriteError(upstream(503, { trace: "do not trust <this>" }), {
      operationId: (d) => d.trace as string,
    });
    expect(outcome.operationId).toBeUndefined();
  });

  it("reads no recorded id outside a tool call, or before the mark", () => {
    expect(markUpstreamRecords()).toBe(0);
    expect(recordedUpstreamTraceId("x-trace", 0)).toBeUndefined();
  });
});

describe("installWriteOutcomeBackstop", () => {
  const install = (answer: unknown) => {
    const handlers = new Map<string, (request: unknown, extra: unknown) => unknown>();
    handlers.set("tools/call", async () => answer);
    expect(installWriteOutcomeBackstop({ _requestHandlers: handlers }, new Set(["w"]))).toBe(true);
    return (name: string, args: Record<string, unknown> = {}) =>
      handlers.get("tools/call")!({ params: { name, arguments: args } }, {}) as Promise<any>;
  };
  const error = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

  it("refuses an SDK input-validation error, which came before any upstream request", async () => {
    const call = install(error("Input validation error: Invalid arguments for tool w: entityId"));
    const result = await call("w");
    expect(result.structuredContent.writeOutcome).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is unknown for any other error result that states no outcome", async () => {
    const result = await install(error("something else"))("w");
    expect(result.structuredContent.writeOutcome.state).toBe("unknown");
  });

  it("leaves an outcome already there, other tools, successes and dry runs alone", async () => {
    const stated = {
      isError: true,
      content: [],
      structuredContent: { writeOutcome: { version: 1, state: "unknown", reason: "r" } },
    };
    expect((await install(stated)("w")).structuredContent).toEqual(stated.structuredContent);
    expect((await install(error("Input validation error: x"))("other")).structuredContent).toBe(
      undefined
    );
    expect((await install({ content: [] })("w")).structuredContent).toBeUndefined();
    expect(
      (await install(error("Input validation error: x"))("w", { dry_run: true })).structuredContent
    ).toBeUndefined();
  });

  it("reports an unavailable handler", () => {
    expect(installWriteOutcomeBackstop({}, new Set(["w"]))).toBe(false);
  });
});

describe("classifyUpstreamWriteError — earlier attempt may have applied", () => {
  it("is unknown for a 404 that followed an ambiguous 503, even for a definitive rejection", () => {
    const outcome = classifyUpstreamWriteError(
      upstream(404, { earlierAttemptMayHaveApplied: true, earlierAttemptStatus: 503, code: 100 }),
      { definitiveRejection: () => true }
    );
    expect(outcome.state).toBe("unknown");
    expect(outcome.reason).toContain("503");
  });
});

describe("bulkRowOutcomeOfFailure", () => {
  const rejection = { definitiveRejection: () => true };
  it("is refused before dispatch and for a definitive upstream 4xx", () => {
    expect(bulkRowOutcomeOfFailure(new Error("bad id"), { dispatched: false })).toBe("refused");
    expect(bulkRowOutcomeOfFailure(upstream(400), { dispatched: true, upstream: rejection })).toBe(
      "refused"
    );
  });
  it("is unknown for a timeout, a 5xx, an unrecognized 4xx and a re-sent write", () => {
    expect(bulkRowOutcomeOfFailure(new Error("timeout"), { dispatched: true })).toBe("unknown");
    expect(bulkRowOutcomeOfFailure(upstream(503), { dispatched: true, upstream: rejection })).toBe(
      "unknown"
    );
    expect(bulkRowOutcomeOfFailure(upstream(400), { dispatched: true })).toBe("unknown");
    expect(
      bulkRowOutcomeOfFailure(upstream(404, { earlierAttemptMayHaveApplied: true }), {
        dispatched: true,
        upstream: rejection,
      })
    ).toBe("unknown");
  });
});

describe("bulkWriteOutcome", () => {
  it("is applied only when every row applied", () => {
    expect(bulkWriteOutcome([{ outcome: "applied" }, { outcome: "applied" }]).state).toBe(
      "applied"
    );
  });
  it("is unknown for any other mix, an empty batch, or rows without an outcome", () => {
    expect(bulkWriteOutcome([{ outcome: "applied" }, { outcome: "refused" }]).state).toBe(
      "unknown"
    );
    expect(bulkWriteOutcome([{ outcome: "refused" }, { outcome: "refused" }]).state).toBe(
      "unknown"
    );
    expect(bulkWriteOutcome([]).state).toBe("unknown");
    expect(bulkWriteOutcome([{}]).state).toBe("unknown");
  });
});

describe("classifyUpstreamWriteError — a 2xx envelope rejection (#493)", () => {
  // An error a platform answers as HTTP 200 with its own error code (TikTok).
  const envelope = (code: number, extra: Record<string, unknown> = {}) =>
    new McpError(JsonRpcErrorCode.Unauthorized, "Invalid access token", {
      httpStatus: 200,
      tiktokCode: code,
      tiktokRequestId: "req-1",
      ...extra,
    });
  const options = {
    envelopeRejection: (d: Record<string, unknown>) => d.tiktokCode === 40105,
    platformCode: (d: Record<string, unknown>) =>
      typeof d.tiktokCode === "number" ? d.tiktokCode : undefined,
    operationId: (d: Record<string, unknown>) =>
      typeof d.tiktokRequestId === "string" ? d.tiktokRequestId : undefined,
  };

  it("refuses, with envelope evidence, a code the package marks as a rejection", () => {
    const outcome = classifyUpstreamWriteError(envelope(40105), options);
    expect(outcome).toEqual({
      version: 1,
      state: "refused",
      evidence: {
        kind: "upstream_envelope_rejection",
        httpStatus: 200,
        platformCode: 40105,
        message: "Invalid access token",
      },
      operationId: "req-1",
    });
    expect(writeOutcomeReaderSchema.safeParse(outcome).success).toBe(true);
    // The outcome a tool advertises in its outputSchema does not carry the form,
    // so a reader still on it reads the refusal as malformed, which is unknown.
    expect(writeOutcomeSchema.safeParse(outcome).success).toBe(false);
  });

  it("carries the bounded error body when there is one", () => {
    const outcome = classifyUpstreamWriteError(envelope(40105, { errorBody: "{...}" }), options);
    expect(outcome.evidence).toMatchObject({ body: "{...}" });
  });

  it("is unknown for a code the package does not mark, or without the option", () => {
    expect(classifyUpstreamWriteError(envelope(40002), options).state).toBe("unknown");
    expect(
      classifyUpstreamWriteError(envelope(40105), { platformCode: options.platformCode }).state
    ).toBe("unknown");
  });

  it("is unknown without a platform code, or when the code is ambiguous", () => {
    expect(
      classifyUpstreamWriteError(envelope(40105), {
        envelopeRejection: () => true,
      }).state
    ).toBe("unknown");
    expect(
      classifyUpstreamWriteError(envelope(40105), { ...options, ambiguous: () => true }).state
    ).toBe("unknown");
  });

  it("is unknown for a 3xx, and never takes a 4xx as an envelope rejection", () => {
    expect(classifyUpstreamWriteError(envelope(40105, { httpStatus: 304 }), options).state).toBe(
      "unknown"
    );
    // A 4xx is judged by `definitiveRejection` only.
    expect(classifyUpstreamWriteError(envelope(40105, { httpStatus: 401 }), options).state).toBe(
      "unknown"
    );
  });

  it("is unknown when an earlier attempt may have applied", () => {
    const outcome = classifyUpstreamWriteError(
      envelope(40105, { earlierAttemptMayHaveApplied: true, earlierAttemptStatus: 200 }),
      options
    );
    expect(outcome.state).toBe("unknown");
  });

  it("is read back from an error it is attached to", () => {
    const error = attachWriteFailureOutcome(envelope(40105), {
      dispatched: true,
      upstream: options,
    });
    expect(writeOutcomeOf(error)?.evidence).toMatchObject({ kind: "upstream_envelope_rejection" });
  });
});
