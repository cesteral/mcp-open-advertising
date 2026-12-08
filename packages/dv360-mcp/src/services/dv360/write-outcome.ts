// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { bulkRowOutcomeOfFailure } from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions } from "@cesteral/shared";

/**
 * How a failed DV360 write reads for the write outcome (#422), shared by every
 * DV360 write tool that declares `writeOutcomeVersion`. The rules are in
 * docs/write-outcome.md.
 *
 * DV360 answers errors in the standard Google error envelope
 * `{ "error": { "code": 400, "message": "...", "status": "INVALID_ARGUMENT" } }`.
 * Only an envelope whose `status` is in {@link DV360_DEFINITIVE_REJECTION_STATUSES}
 * is a refusal; every other 4xx (a proxy's plain text, an HTML page, a status
 * outside the set, a truncated body) is `unknown`.
 */

/**
 * The google.rpc.Code values that mean the service examined the request and
 * rejected it without applying it.
 *
 * basis: Google's API error model, "API Design Guide" (https://cloud.google.com/apis/design/errors),
 * the error model the DV360 Discovery document cites for its `Status` type
 * (src/generated/schemas/types.ts, `Status`): INVALID_ARGUMENT, FAILED_PRECONDITION
 * and OUT_OF_RANGE (HTTP 400), UNAUTHENTICATED (401), PERMISSION_DENIED (403),
 * NOT_FOUND (404) and ALREADY_EXISTS (409) are request-level rejections.
 * RESOURCE_EXHAUSTED (429) is in because DV360HttpClient (executeWithRetry)
 * already treats a 429 as "rejected WITHOUT processing" and re-sends it for
 * every method, including POST.
 *
 * Deliberately NOT in the set, so they stay `unknown`: ABORTED (409; a
 * concurrency conflict that the API guide says may be a retried request's own
 * effect), CANCELLED (499), UNKNOWN, INTERNAL, UNAVAILABLE, DEADLINE_EXCEEDED
 * (all 5xx) and any status this list does not name.
 */
export const DV360_DEFINITIVE_REJECTION_STATUSES: ReadonlySet<string> = new Set([
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "OUT_OF_RANGE",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "RESOURCE_EXHAUSTED",
]);

/**
 * The Google error envelope's own fields in a raw error body, for
 * `McpError.data`. Empty unless the body is a Google error object whose
 * `error.status` is a string and whose `error.code` is the HTTP status
 * (so a body that merely contains the word is not mistaken for the envelope).
 * Parsed from the whole body: `data.errorBody` is cut at 500 characters.
 */
export function googleErrorFields(
  httpStatus: number,
  rawBody: string
): { googleStatus?: string; googleCode?: number } {
  try {
    const parsed = JSON.parse(rawBody) as { error?: { code?: unknown; status?: unknown } } | null;
    const error = parsed?.error;
    if (
      error &&
      typeof error === "object" &&
      typeof error.status === "string" &&
      /^[A-Z_]{3,40}$/.test(error.status) &&
      error.code === httpStatus
    ) {
      return { googleStatus: error.status, googleCode: error.code };
    }
  } catch {
    // not JSON: not the platform's envelope
  }
  return {};
}

/** The DV360 fields the shared classifier reads from an upstream error. */
export const dv360WriteOutcomeOptions: UpstreamWriteErrorOptions = {
  definitiveRejection: (data) =>
    typeof data.googleStatus === "string" &&
    DV360_DEFINITIVE_REJECTION_STATUSES.has(data.googleStatus),
  platformCode: (data) => (typeof data.googleStatus === "string" ? data.googleStatus : undefined),
};

/** The outcome of one failed row of a bulk write. */
export function dv360RowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: dv360WriteOutcomeOptions });
}
