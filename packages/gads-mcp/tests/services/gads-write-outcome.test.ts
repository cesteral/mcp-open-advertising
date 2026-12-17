// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it, vi } from "vitest";
import { McpError, JsonRpcErrorCode, classifyUpstreamWriteError } from "@cesteral/shared";
import { GAdsService } from "../../src/services/gads/gads-service.js";
import {
  GADS_DEFINITIVE_REJECTION_STATUSES,
  gadsRowFailureOutcome,
  gadsWriteOutcomeOptions,
  googleAdsErrorFields,
  isGadsDefinitiveRejection,
  mutateAnswerOutcome,
  mutateRowOutcome,
  partialFailureErrors,
  resourceNameOfMutateResult,
} from "../../src/services/gads/write-outcome.js";

const R = (n: number) => ({ resourceName: `customers/1/campaigns/${n}` });
const failure = (index: number, message = "boom") => ({
  details: [
    {
      errors: [{ message, location: { fieldPathElements: [{ fieldName: "operations", index }] } }],
    },
  ],
});

describe("mutateAnswerOutcome", () => {
  it("is applied only when every operation has a resource name and no partial failure", () => {
    expect(mutateAnswerOutcome({ results: [R(1), R(2)] }, 2, "rid").state).toBe("applied");
    expect(mutateAnswerOutcome({ results: [R(1), R(2)] }, 2, "rid").operationId).toBe("rid");
  });

  it("reads a nested resource name (campaignBudgetResult-style)", () => {
    expect(resourceNameOfMutateResult({ x: { resourceName: "customers/1/a/2" } })).toBe(
      "customers/1/a/2"
    );
  });

  it.each([
    ["no body", undefined],
    ["an array body", []],
    ["no results", {}],
    ["too few results", { results: [R(1)] }],
    ["an empty result", { results: [R(1), {}] }],
    ["a blank resource name", { results: [R(1), { resourceName: "" }] }],
    ["a partial failure", { results: [R(1), R(2)], partialFailureError: failure(1) }],
  ])("is unknown for %s", (_label, body) => {
    expect(mutateAnswerOutcome(body, 2).state).toBe("unknown");
  });
});

describe("partial failure rows", () => {
  it("names the failed operation index and leaves the others to their results", () => {
    const body = { results: [R(1), {}, R(3)], partialFailureError: failure(1, "gone") };
    const partial = partialFailureErrors(body);
    expect(partial.present).toBe(true);
    expect(mutateRowOutcome(body, 0, partial)).toEqual({
      outcome: "applied",
      resourceName: "customers/1/campaigns/1",
    });
    expect(mutateRowOutcome(body, 1, partial)).toEqual({ outcome: "unknown", error: "gone" });
    expect(mutateRowOutcome(body, 2, partial).outcome).toBe("applied");
  });

  it("never reads an operation with no result as applied, even when the error names none", () => {
    const body = { results: [R(1), {}], partialFailureError: { details: [{ errors: [{}] }] } };
    const partial = partialFailureErrors(body);
    expect(partial.unmapped).toBe(1);
    expect(mutateRowOutcome(body, 1, partial).outcome).toBe("unknown");
  });

  it("counts a null partialFailureError as absent (Google sends null when nothing failed)", () => {
    expect(partialFailureErrors({ results: [R(1)], partialFailureError: null }).present).toBe(
      false
    );
  });
});

const adsBody = (
  status: string,
  code: number,
  ...errorCodes: Array<Record<string, string>>
): string =>
  JSON.stringify({
    error: {
      code,
      message: "m",
      status,
      details: [
        {
          "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
          errors: (errorCodes.length ? errorCodes : [{ requestError: "BAD_RESOURCE_ID" }]).map(
            (errorCode) => ({ errorCode, message: "x" })
          ),
          requestId: "rid-1",
        },
      ],
    },
  });

/** The fields the classifier reads: the HTTP status and the envelope's own. */
const fields = (code: number, raw: string): Record<string, unknown> => ({
  httpStatus: code,
  ...googleAdsErrorFields(code, raw),
});

/** An upstream error as the client builds it (`executeWithRetry` + `buildErrorData`). */
const upstreamError = (code: number, raw: string, extra: Record<string, unknown> = {}) =>
  new McpError(JsonRpcErrorCode.InvalidRequest, "Google Ads said no", {
    httpStatus: code,
    errorBody: raw.slice(0, 500),
    ...googleAdsErrorFields(code, raw),
    ...extra,
  });

describe("the definitive-rejection set (#493)", () => {
  it("is exactly the client-error statuses of Google's canonical table", () => {
    expect(Object.fromEntries(GADS_DEFINITIVE_REJECTION_STATUSES)).toEqual({
      INVALID_ARGUMENT: 400,
      FAILED_PRECONDITION: 400,
      OUT_OF_RANGE: 400,
      UNAUTHENTICATED: 401,
      PERMISSION_DENIED: 403,
      NOT_FOUND: 404,
      ALREADY_EXISTS: 409,
    });
  });

  it.each([
    ["INVALID_ARGUMENT", 400],
    ["FAILED_PRECONDITION", 400],
    ["OUT_OF_RANGE", 400],
    ["UNAUTHENTICATED", 401],
    ["PERMISSION_DENIED", 403],
    ["NOT_FOUND", 404],
    ["ALREADY_EXISTS", 409],
  ])("refuses %s %i with upstream_rejection evidence", (status, code) => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(code, adsBody(status, code)),
      gadsWriteOutcomeOptions(0)
    );
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_rejection",
      httpStatus: code,
      platformCode: status,
    });
  });

  it.each([
    ["ABORTED", 409],
    ["CANCELLED", 499],
    ["RESOURCE_EXHAUSTED", 429],
    ["INTERNAL", 500],
    ["UNAVAILABLE", 503],
    ["DEADLINE_EXCEEDED", 504],
  ])("leaves %s %i unknown", (status, code) => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(code, adsBody(status, code)),
      gadsWriteOutcomeOptions(0)
    );
    expect(outcome.state).toBe("unknown");
  });

  it("refuses RESOURCE_EXHAUSTED only when every error is QuotaError.RESOURCE_TEMPORARILY_EXHAUSTED", () => {
    const rate = { quotaError: "RESOURCE_TEMPORARILY_EXHAUSTED" };
    const quota = { quotaError: "RESOURCE_EXHAUSTED" };
    expect(isGadsDefinitiveRejection(fields(429, adsBody("RESOURCE_EXHAUSTED", 429, rate)))).toBe(
      true
    );
    expect(
      isGadsDefinitiveRejection(fields(429, adsBody("RESOURCE_EXHAUSTED", 429, rate, quota)))
    ).toBe(false);
    expect(isGadsDefinitiveRejection(fields(429, adsBody("RESOURCE_EXHAUSTED", 429, quota)))).toBe(
      false
    );
  });

  // The owner's review of #509: an allowlisted RPC status counts only with the
  // HTTP status Google's table pairs it with. The envelope's `code` matches the
  // HTTP status in every case here, so only the pairing decides.
  it.each([
    ["NOT_FOUND", 429],
    ["NOT_FOUND", 400],
    ["INVALID_ARGUMENT", 404],
    ["INVALID_ARGUMENT", 409],
    ["FAILED_PRECONDITION", 412],
    ["UNAUTHENTICATED", 403],
    ["PERMISSION_DENIED", 401],
    ["ALREADY_EXISTS", 400],
    ["OUT_OF_RANGE", 416],
  ])("leaves %s on HTTP %i unknown: not the documented pair", (status, code) => {
    expect(isGadsDefinitiveRejection(fields(code, adsBody(status, code)))).toBe(false);
    const outcome = classifyUpstreamWriteError(
      upstreamError(code, adsBody(status, code)),
      gadsWriteOutcomeOptions(0)
    );
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("leaves the rate-limit RESOURCE_EXHAUSTED unknown on any HTTP status but 429", () => {
    const rate = { quotaError: "RESOURCE_TEMPORARILY_EXHAUSTED" };
    expect(isGadsDefinitiveRejection(fields(403, adsBody("RESOURCE_EXHAUSTED", 403, rate)))).toBe(
      false
    );
    expect(isGadsDefinitiveRejection(fields(400, adsBody("RESOURCE_EXHAUSTED", 400, rate)))).toBe(
      false
    );
  });

  it("needs the HTTP status: fields without it are not a refusal", () => {
    expect(isGadsDefinitiveRejection(googleAdsErrorFields(404, adsBody("NOT_FOUND", 404)))).toBe(
      false
    );
  });

  it("never refuses a request sent with partialFailure: true", () => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(400, adsBody("INVALID_ARGUMENT", 400)),
      gadsWriteOutcomeOptions(0, true)
    );
    expect(outcome.state).toBe("unknown");
    expect(
      gadsRowFailureOutcome(upstreamError(400, adsBody("INVALID_ARGUMENT", 400)), true, true)
    ).toBe("unknown");
  });

  it("leaves a re-sent write unknown even for a status in the set", () => {
    const outcome = classifyUpstreamWriteError(
      upstreamError(404, adsBody("NOT_FOUND", 404), {
        earlierAttemptMayHaveApplied: true,
        earlierAttemptStatus: 503,
      }),
      gadsWriteOutcomeOptions(0)
    );
    expect(outcome.state).toBe("unknown");
  });
});

describe("googleAdsErrorFields", () => {
  it("reads the status and the GoogleAdsFailure error codes", () => {
    expect(googleAdsErrorFields(400, adsBody("INVALID_ARGUMENT", 400))).toEqual({
      googleStatus: "INVALID_ARGUMENT",
      googleCode: 400,
      googleAdsErrorCodes: ["requestError.BAD_RESOURCE_ID"],
    });
  });

  it.each([
    ["plain text", "Bad Request"],
    ["no details", JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT" } })],
    [
      "details without a GoogleAdsFailure",
      JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest" }],
        },
      }),
    ],
    ["a code that is not the HTTP status", adsBody("NOT_FOUND", 404)],
    ["a lower-case status", adsBody("invalid_argument", 400)],
    [
      "the gRPC Status form (numeric code, no error wrapper)",
      JSON.stringify({ code: 3, message: "m", details: [] }),
    ],
  ])("is empty for %s", (_label, raw) => {
    expect(googleAdsErrorFields(400, raw)).toEqual({});
  });
});

describe("gadsRowFailureOutcome", () => {
  it("is refused for a definitive rejection of a single-operation request", () => {
    expect(gadsRowFailureOutcome(upstreamError(404, adsBody("NOT_FOUND", 404)))).toBe("refused");
  });

  it("is unknown for an upstream failure outside Google Ads' envelope", () => {
    const rejected = new McpError(JsonRpcErrorCode.InvalidRequest, "bad", {
      httpStatus: 400,
      errorBody: '{"error":{"code":400,"status":"INVALID_ARGUMENT"}}',
    });
    expect(gadsRowFailureOutcome(rejected)).toBe("unknown");
    expect(gadsRowFailureOutcome(new Error("timeout"))).toBe("unknown");
  });

  it("is refused for a failure raised before the request", () => {
    expect(gadsRowFailureOutcome(new Error("local check"), false)).toBe("refused");
  });
});

describe("GAdsService.bulkUpdateStatus rows", () => {
  const service = (fetch: ReturnType<typeof vi.fn>) =>
    new GAdsService(
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
      { consume: vi.fn().mockResolvedValue(undefined) } as any,
      { fetch } as any
    );

  it("refuses, before any request, a status the entity type cannot take", async () => {
    const fetch = vi.fn();
    const { results } = await service(fetch).bulkUpdateStatus(
      "campaignBudget",
      "1",
      ["b1"],
      "ENABLED"
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, outcome: "refused" });
  });

  it("states a row outcome for REMOVED too: a partial failure is unknown for its row", async () => {
    const fetch = vi.fn().mockResolvedValue({
      results: [R(1), {}],
      partialFailureError: failure(1, "already removed"),
    });
    const { results } = await service(fetch).bulkUpdateStatus(
      "campaign",
      "1",
      ["1", "2"],
      "REMOVED"
    );
    expect(results.map((r) => r.outcome)).toEqual(["applied", "unknown"]);
    expect(results.map((r) => r.success)).toEqual([true, false]);
  });
});
