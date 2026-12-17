// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  bulkRowOutcomeOfFailure,
  recordedUpstreamTraceId,
  sanitizeOperationId,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/** Response header Google Ads sets on every API answer: the request id. */
// basis: unverified (from memory of the Google Ads API's response headers, not
// read from a vendor page in this change). It only names the write in the
// outcome's optional `operationId`; a wrong header name means no id, never a
// wrong outcome, and `sanitizeOperationId` bounds what is carried.
export const GADS_REQUEST_ID_HEADER = "request-id";

/**
 * How a Google Ads write reads for the write outcome (#422, #444, #493). The
 * rules and their sources are in packages/gads-mcp/docs/write-outcome.md.
 *
 * Google Ads answers a failed request with a google.rpc.Status whose details
 * carry a `GoogleAdsFailure`; over REST it is the Google JSON error envelope
 * `{ "error": { "code": <http status>, "message", "status": "<google.rpc.Code>",
 * "details": [{ "@type": "…/google.ads.googleads.vNN.errors.GoogleAdsFailure",
 * "errors": [{ "errorCode": { "<category>": "<value>" }, … }], "requestId" }] } }`
 * (`parseGAdsErrors` in gads-http-client.ts reads the same envelope). Only that
 * envelope, with a `status` in {@link GADS_DEFINITIVE_REJECTION_STATUSES} answered
 * with that status's documented HTTP status, on a request that was not sent
 * with `partialFailure: true`, is a refusal.
 */

/**
 * The google.rpc.Code values that mean Google Ads examined the request and
 * rejected it without applying any of it.
 *
 * basis: Google Ads API, "Understand API errors"
 * (https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors):
 * the error model is "based on gRPC Status codes", returned as a Status object
 * whose details carry a `GoogleAdsFailure`. Its canonical code table labels
 * INVALID_ARGUMENT, FAILED_PRECONDITION and OUT_OF_RANGE (HTTP 400),
 * UNAUTHENTICATED (401), PERMISSION_DENIED (403), NOT_FOUND (404) and
 * ALREADY_EXISTS (409) as client errors ("These require changes to the request
 * or your application's state/credentials"; "Don't retry without fixing the
 * request").
 * basis: Google Ads API reference, `partial_failure` of every Mutate*Request
 * (MutateCampaignsRequest, MutateAdGroupAdsRequest, MutateAssetsRequest, …;
 * https://developers.google.com/google-ads/api/reference/rpc/latest/MutateCampaignsRequest):
 * "If false, all operations will be carried out in one transaction if and only
 * if they are all valid." "Default is false." So a request sent without
 * `partialFailure` that is answered with one of these codes applied nothing.
 * With `partialFailure: true` "successful operations will be carried out and
 * invalid operations will return errors", and the docs do not say an error
 * answer to such a request applied nothing, so it is never `refused` here
 * ({@link gadsWriteOutcomeOptions}).
 *
 * RESOURCE_EXHAUSTED (429) is deliberately NOT in this set: the same table
 * calls it a "Client/Server error" (quota exhausted OR a system overloaded).
 * It counts only through {@link GADS_RATE_LIMIT_REJECTION}.
 *
 * Also NOT in the set, so they stay `unknown`: ABORTED (409; the table calls
 * it a concurrency conflict and puts it on the retry list), CANCELLED (499),
 * UNKNOWN, INTERNAL, DATA_LOSS, UNIMPLEMENTED, UNAVAILABLE, DEADLINE_EXCEEDED
 * (5xx; "transient server errors" the page says to retry), and any status this
 * list does not name.
 *
 * Each status counts only with the HTTP status the same table pairs it with:
 * an answer whose RPC status and HTTP status are not that documented pair
 * (HTTP 429 with `status: "NOT_FOUND"`, say) is inconsistent, so it is not
 * the platform's own rejection and stays `unknown`.
 */
export const GADS_DEFINITIVE_REJECTION_STATUSES: ReadonlyMap<string, number> = new Map([
  ["INVALID_ARGUMENT", 400],
  ["FAILED_PRECONDITION", 400],
  ["OUT_OF_RANGE", 400],
  ["UNAUTHENTICATED", 401],
  ["PERMISSION_DENIED", 403],
  ["NOT_FOUND", 404],
  ["ALREADY_EXISTS", 409],
]);

/** RESOURCE_EXHAUSTED's documented HTTP status in the same table. */
export const GADS_RESOURCE_EXHAUSTED_HTTP_STATUS = 429;

/**
 * The one `GoogleAdsFailure` error code that makes a RESOURCE_EXHAUSTED answer
 * a refusal: every error in the failure must be this rate-limit code.
 *
 * basis: Google Ads API, "Rate limits"
 * (https://developers.google.com/google-ads/api/docs/best-practices/rate-limits):
 * "Requests that violate rate limits are rejected with the error:"
 * QuotaError.RESOURCE_TEMPORARILY_EXHAUSTED. A RESOURCE_EXHAUSTED carrying any
 * other code (QuotaError.RESOURCE_EXHAUSTED, a system overload, no code) is
 * `unknown`. The client never re-sends a `:mutate` POST after a 429 (no
 * `isPlatformThrottle` hook), so the answer is the write's only attempt.
 */
export const GADS_RATE_LIMIT_REJECTION = "quotaError.RESOURCE_TEMPORARILY_EXHAUSTED";

const GOOGLE_ADS_FAILURE_TYPE = /\/google\.ads\.googleads\.v\d+\.errors\.GoogleAdsFailure$/;

/**
 * The Google Ads error envelope's own fields in a raw error body, for
 * `McpError.data` (the client's `buildErrorData`). Empty unless the body is a
 * Google error object whose `error.status` is an upper-case code, whose
 * `error.code` is the HTTP status, and whose `details` carry a
 * `GoogleAdsFailure` (so a Google front end's or a proxy's error is not taken
 * for the Ads API's own). Parsed from the whole body: `data.errorBody` is cut
 * at 500 characters.
 */
export function googleAdsErrorFields(
  httpStatus: number,
  rawBody: string
): { googleStatus?: string; googleCode?: number; googleAdsErrorCodes?: string[] } {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: unknown; status?: unknown; details?: unknown };
    } | null;
    const error = parsed?.error;
    if (
      !error ||
      typeof error !== "object" ||
      typeof error.status !== "string" ||
      !/^[A-Z_]{3,40}$/.test(error.status) ||
      error.code !== httpStatus ||
      !Array.isArray(error.details)
    ) {
      return {};
    }
    const failures = error.details.filter(
      (d): d is Record<string, unknown> =>
        isObject(d) && typeof d["@type"] === "string" && GOOGLE_ADS_FAILURE_TYPE.test(d["@type"])
    );
    if (failures.length === 0) return {};
    const codes: string[] = [];
    for (const failure of failures) {
      const errors = Array.isArray(failure.errors) ? failure.errors : [];
      for (const err of errors) {
        const errorCode = isObject(err) && isObject(err.errorCode) ? err.errorCode : {};
        const entries = Object.entries(errorCode);
        const [only] = entries;
        // One error, one code: anything else is unreadable and stays out.
        codes.push(
          entries.length === 1 && only && typeof only[1] === "string" ? `${only[0]}.${only[1]}` : ""
        );
      }
    }
    return { googleStatus: error.status, googleCode: error.code, googleAdsErrorCodes: codes };
  } catch {
    // not JSON: not the platform's envelope
  }
  return {};
}

/** Whether `data` (an upstream error's fields) is a Google Ads definitive rejection. */
export function isGadsDefinitiveRejection(data: Record<string, unknown>): boolean {
  const status = data.googleStatus;
  const httpStatus = data.httpStatus;
  if (typeof status !== "string" || typeof httpStatus !== "number") return false;
  // The documented (RPC status, HTTP status) pair, and nothing else.
  const documented = GADS_DEFINITIVE_REJECTION_STATUSES.get(status);
  if (documented !== undefined) return documented === httpStatus;
  if (status !== "RESOURCE_EXHAUSTED" || httpStatus !== GADS_RESOURCE_EXHAUSTED_HTTP_STATUS) {
    return false;
  }
  const codes = data.googleAdsErrorCodes;
  return (
    Array.isArray(codes) &&
    codes.length > 0 &&
    codes.every((code) => code === GADS_RATE_LIMIT_REJECTION)
  );
}

/**
 * The classifier options for a Google Ads write. `partialFailure` says the
 * request was sent with `partialFailure: true`: an error answer to it is never
 * a refusal (see {@link GADS_DEFINITIVE_REJECTION_STATUSES}).
 */
export function gadsWriteOutcomeOptions(
  sinceRecord: number,
  partialFailure = false
): UpstreamWriteErrorOptions {
  return {
    ...(partialFailure ? {} : { definitiveRejection: isGadsDefinitiveRejection }),
    platformCode: (data) => (typeof data.googleStatus === "string" ? data.googleStatus : undefined),
    operationId: (data) => requestIdOfErrorBody(data.errorBody),
    operationIdHeader: GADS_REQUEST_ID_HEADER,
    sinceRecord,
  };
}

/** {@link gadsWriteOutcomeOptions} for a request sent with `partialFailure: true`. */
export const gadsPartialFailureWriteOutcomeOptions = (sinceRecord: number) =>
  gadsWriteOutcomeOptions(sinceRecord, true);

function requestIdOfErrorBody(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  const match = /"requestId"\s*:\s*"([^"]{1,128})"/.exec(body);
  return match?.[1];
}

/**
 * The outcome of one failed row of a bulk write whose request was dispatched.
 * Rows of one batch share one request, so no row claims a request id. Pass
 * `partialFailure` when the request was sent with `partialFailure: true`.
 */
export function gadsRowFailureOutcome(
  error: unknown,
  dispatched = true,
  partialFailure = false
): Exclude<BulkRowOutcome, "applied"> {
  const {
    operationIdHeader: _header,
    sinceRecord: _since,
    ...options
  } = gadsWriteOutcomeOptions(0, partialFailure);
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: options });
}

/** The request id of the write's own answer (the last answer after `since`). */
export function gadsRequestId(since: number): string | undefined {
  return sanitizeOperationId(recordedUpstreamTraceId(GADS_REQUEST_ID_HEADER, since));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The resource name of one `MutateOperationResult`, top-level or one level down. */
export function resourceNameOfMutateResult(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  if (typeof entry.resourceName === "string" && entry.resourceName.length > 0) {
    return entry.resourceName;
  }
  for (const value of Object.values(entry)) {
    if (
      isObject(value) &&
      typeof value.resourceName === "string" &&
      value.resourceName.length > 0
    ) {
      return value.resourceName;
    }
  }
  return undefined;
}

/**
 * Per-operation errors of a `partialFailureError` (a google.rpc.Status whose
 * details are `GoogleAdsFailure`s), by `operations[]` index. `unmapped` counts
 * errors that name no operation.
 */
export function partialFailureErrors(result: unknown): {
  byIndex: Map<number, string>;
  unmapped: number;
  present: boolean;
} {
  const byIndex = new Map<number, string>();
  let unmapped = 0;
  const partial = isObject(result) ? result.partialFailureError : undefined;
  if (partial === undefined || partial === null) return { byIndex, unmapped, present: false };
  const details = isObject(partial) && Array.isArray(partial.details) ? partial.details : [];
  for (const detail of details) {
    const errors = isObject(detail) && Array.isArray(detail.errors) ? detail.errors : [];
    for (const err of errors) {
      const e = isObject(err) ? err : {};
      const location = isObject(e.location) ? e.location : {};
      const elements = Array.isArray(location.fieldPathElements) ? location.fieldPathElements : [];
      const op = elements.find(
        (el): el is Record<string, unknown> =>
          isObject(el) && el.fieldName === "operations" && el.index != null
      );
      const message =
        typeof e.message === "string"
          ? e.message
          : e.errorCode
            ? JSON.stringify(e.errorCode)
            : "Unknown error";
      if (op !== undefined && Number.isInteger(Number(op.index)) && Number(op.index) >= 0) {
        byIndex.set(Number(op.index), message);
      } else {
        unmapped++;
      }
    }
  }
  return { byIndex, unmapped, present: true };
}

/**
 * The outcome of one operation row of a `:mutate` answer that came back 2xx.
 * `applied` only when the answer carries that operation's resource name and the
 * response names no error for it; a row with a per-operation error or an empty
 * result did not apply, but nothing in a 2xx shows it was refused, so it is
 * `unknown`.
 */
export function mutateRowOutcome(
  result: unknown,
  index: number,
  partial: ReturnType<typeof partialFailureErrors>
): { outcome: BulkRowOutcome; resourceName?: string; error?: string } {
  const error = partial.byIndex.get(index);
  if (error !== undefined) return { outcome: "unknown", error };
  const results = isObject(result) && Array.isArray(result.results) ? result.results : [];
  const resourceName = resourceNameOfMutateResult(results[index]);
  if (resourceName === undefined) {
    return {
      outcome: "unknown",
      error: partial.present
        ? "Operation produced no result (the response reports a partial failure)"
        : "Operation produced no result",
    };
  }
  return { outcome: "applied", resourceName };
}

/**
 * The outcome of a 2xx answer to a `:mutate` of `operations` operations that
 * must all apply together (a single entity write, or an atomic batch). Applied
 * only when the answer reports no partial failure and carries a resource name
 * for every operation; anything else does not confirm the write.
 */
export function mutateAnswerOutcome(
  result: unknown,
  operations: number,
  operationId?: string
): WriteOutcome {
  if (!isObject(result)) {
    return writeOutcomeUnknown("Google Ads answered 2xx with no readable result", operationId);
  }
  const partial = partialFailureErrors(result);
  if (partial.present) {
    return writeOutcomeUnknown(
      "Google Ads answered 2xx with a partialFailureError, so the write is not confirmed",
      operationId
    );
  }
  const results = Array.isArray(result.results) ? result.results : [];
  if (results.length !== operations) {
    return writeOutcomeUnknown(
      `Google Ads answered 2xx with ${results.length} results for ${operations} operation(s), so the write is not confirmed`,
      operationId
    );
  }
  for (let i = 0; i < operations; i++) {
    if (resourceNameOfMutateResult(results[i]) === undefined) {
      return writeOutcomeUnknown(
        "Google Ads answered 2xx without a resource name for every operation, so the write is not confirmed",
        operationId
      );
    }
  }
  return writeOutcomeApplied(operationId);
}

/**
 * {@link mutateAnswerOutcome} for a 2xx answer to an atomic
 * `googleAds:mutate` of `operations` operations: its results are
 * `mutateOperationResponses[]`, each holding one typed result (e.g.
 * `campaignResult: { resourceName }`).
 * basis: Google Ads API v26 Discovery, `Services__MutateGoogleAdsResponse`
 * (`mutateOperationResponses`, "All responses for the mutate";
 * `partialFailureError`) and `Services__MutateOperationResponse`.
 */
export function googleAdsMutateAnswerOutcome(
  result: unknown,
  operations: number,
  operationId?: string
): WriteOutcome {
  if (!isObject(result)) return mutateAnswerOutcome(result, operations, operationId);
  const { mutateOperationResponses, ...rest } = result;
  return mutateAnswerOutcome(
    { ...rest, results: Array.isArray(mutateOperationResponses) ? mutateOperationResponses : [] },
    operations,
    operationId
  );
}
