// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * basis: Campaign Manager 360 API, "Standard Error Responses"
 * (https://developers.google.com/doubleclick-advertisers/core_errors): the
 * error envelope `{ error: { errors: [{ domain, reason, message }], code, message } }`
 * and the (status, reason) rows whose description says the request failed.
 */

import { describe, expect, it } from "vitest";
import { classifyUpstreamWriteError, McpError, JsonRpcErrorCode } from "@cesteral/shared";
import {
  CM360_DEFINITIVE_REJECTION_REASONS,
  cm360AfterFirstWriteOptions,
  cm360ErrorFields,
  cm360RowFailureOutcome,
  cm360WriteOutcomeOptions,
  isCm360DefinitiveRejection,
} from "../../src/services/cm360/write-outcome.js";

const body = (code: number, ...reasons: string[]) =>
  JSON.stringify({
    error: { code, message: "m", errors: reasons.map((reason) => ({ domain: "global", reason })) },
  });

/** A body whose entries name their own domain (`undefined` leaves it out). */
const bodyWithDomains = (code: number, ...entries: Array<[string | undefined, string]>) =>
  JSON.stringify({
    error: {
      code,
      message: "m",
      errors: entries.map(([domain, reason]) =>
        domain === undefined ? { reason } : { domain, reason }
      ),
    },
  });

/** An upstream error as the client builds it (`executeWithRetry` + `buildErrorData`). */
const upstreamError = (status: number, raw: string, extra: Record<string, unknown> = {}) =>
  new McpError(JsonRpcErrorCode.InvalidRequest, "CM360 said no", {
    httpStatus: status,
    errorBody: raw.slice(0, 500),
    ...cm360ErrorFields(status, raw),
    ...extra,
  });

describe("CM360_DEFINITIVE_REJECTION_REASONS", () => {
  it("is exactly the core_errors rows that say the request failed", () => {
    expect([...CM360_DEFINITIVE_REJECTION_REASONS].sort()).toEqual(
      [
        "400:invalid",
        "400:invalidParameter",
        "403:forbidden",
        "403:userRateLimitExceeded",
        "404:notFound",
        "409:conflict",
        "409:duplicate",
      ].sort()
    );
  });
});

describe("cm360ErrorFields", () => {
  it("reads the reasons of CM360's documented envelope", () => {
    expect(cm360ErrorFields(400, body(400, "invalid", "required"))).toEqual({
      cm360Reasons: ["invalid", "required"],
      cm360Domains: ["global", "global"],
      googleCode: 400,
    });
    expect(cm360ErrorFields(400, bodyWithDomains(400, [undefined, "invalid"]))).toMatchObject({
      cm360Domains: [null],
    });
  });

  it.each([
    ["plain text", "Bad Request"],
    ["no errors[]", JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT" } })],
    ["an empty errors[]", JSON.stringify({ error: { code: 400, errors: [] } })],
    ["a code that is not the HTTP status", body(404, "notFound")],
    ["an error with no reason", JSON.stringify({ error: { code: 400, errors: [{}] } })],
    ["a non-string reason", JSON.stringify({ error: { code: 400, errors: [{ reason: 7 }] } })],
  ])("is empty for %s", (_label, raw) => {
    expect(cm360ErrorFields(400, raw)).toEqual({});
  });
});

describe("classification", () => {
  it.each([...CM360_DEFINITIVE_REJECTION_REASONS].map((k) => k.split(":")))(
    "refuses %s %s with upstream_rejection evidence",
    (status, reason) => {
      const outcome = classifyUpstreamWriteError(
        upstreamError(Number(status), body(Number(status), reason!)),
        cm360WriteOutcomeOptions
      );
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({
        kind: "upstream_rejection",
        httpStatus: Number(status),
        platformCode: reason,
      });
    }
  );

  it.each([
    [400, "badRequest"],
    [401, "authError"],
    [403, "insufficientPermissions"],
    [403, "quotaExceeded"],
    [429, "rateLimitExceeded"],
    [500, "internalError"],
    [503, "backendError"],
  ])("leaves %i %s unknown", (status, reason) => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(status, body(status, reason)),
      cm360WriteOutcomeOptions
    );
    expect(outcome.state).toBe("unknown");
  });

  it("leaves a re-sent write unknown even for a reason in the set", () => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(404, body(404, "notFound"), {
        earlierAttemptMayHaveApplied: true,
        earlierAttemptStatus: 503,
      }),
      cm360WriteOutcomeOptions
    );
    expect(outcome.state).toBe("unknown");
  });

  it("refuses nothing once a multi-request write has written (cm360AfterFirstWriteOptions)", () => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(404, body(404, "notFound")),
      cm360AfterFirstWriteOptions
    );
    expect(outcome.state).toBe("unknown");
  });

  it("needs every reason in the set", () => {
    const global = (n: number) => Array(n).fill("global");
    expect(
      isCm360DefinitiveRejection({
        httpStatus: 400,
        cm360Reasons: ["invalid"],
        cm360Domains: global(1),
      })
    ).toBe(true);
    expect(
      isCm360DefinitiveRejection({
        httpStatus: 400,
        cm360Reasons: ["invalid", "badRequest"],
        cm360Domains: global(2),
      })
    ).toBe(false);
    expect(
      isCm360DefinitiveRejection({ httpStatus: 400, cm360Reasons: [], cm360Domains: [] })
    ).toBe(false);
    expect(isCm360DefinitiveRejection({ httpStatus: 400 })).toBe(false);
  });

  it.each([
    ["no domain", [[undefined, "notFound"]]],
    ["a foreign domain", [["dfareporting", "notFound"]]],
    ["usageLimits (another Google domain)", [["usageLimits", "notFound"]]],
    [
      "a mix of global and a foreign domain",
      [
        ["global", "notFound"],
        ["youtube.common", "notFound"],
      ],
    ],
    [
      "a mix of global and no domain",
      [
        ["global", "notFound"],
        [undefined, "notFound"],
      ],
    ],
  ] as Array<[string, Array<[string | undefined, string]>]>)(
    "leaves a cited reason unknown on an entry with %s",
    (_label, entries) => {
      const outcome = classifyUpstreamWriteError(
        upstreamError(404, bodyWithDomains(404, ...entries)),
        cm360WriteOutcomeOptions
      );
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  );

  it("refuses when every entry is global and cited", () => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(404, bodyWithDomains(404, ["global", "notFound"], ["global", "notFound"])),
      cm360WriteOutcomeOptions
    );
    expect(outcome.state).toBe("refused");
  });

  it("never reads a domain from the reason fields alone (no domain fields: not refused)", () => {
    expect(isCm360DefinitiveRejection({ httpStatus: 404, cm360Reasons: ["notFound"] })).toBe(false);
  });

  it("states a bulk row refused for a definitive rejection, unknown otherwise", () => {
    expect(cm360RowFailureOutcome(upstreamError(409, body(409, "conflict")))).toBe("refused");
    expect(cm360RowFailureOutcome(upstreamError(400, body(400, "badRequest")))).toBe("unknown");
    expect(cm360RowFailureOutcome(new Error("timeout"))).toBe("unknown");
  });
});
