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

/**
 * How a Google Ads write reads for the write outcome (#422, #444). The rules and
 * their sources are in packages/gads-mcp/docs/write-outcome.md.
 *
 * Google Ads has NO definitive-rejection set here. The package carries no
 * platform-facts entry, `// basis:` comment or client logic that grounds an
 * error code as "the write did not happen", so every upstream 4xx is `unknown`
 * and the only refusals are checks that ran before any request left
 * (`pre_dispatch`). That is deliberate (owner rule 2, 7 Dec 2026): do not add a
 * `definitiveRejection` without a citable basis next to it.
 */

/** Response header Google Ads sets on every API answer: the request id. */
// basis: unverified (from memory of the Google Ads API's response headers, not
// read from a vendor page in this change). It only names the write in the
// outcome's optional `operationId`; a wrong header name means no id, never a
// wrong outcome, and `sanitizeOperationId` bounds what is carried.
export const GADS_REQUEST_ID_HEADER = "request-id";

export function gadsWriteOutcomeOptions(sinceRecord: number): UpstreamWriteErrorOptions {
  return {
    operationId: (data) => requestIdOfErrorBody(data.errorBody),
    operationIdHeader: GADS_REQUEST_ID_HEADER,
    sinceRecord,
  };
}

function requestIdOfErrorBody(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  const match = /"requestId"\s*:\s*"([^"]{1,128})"/.exec(body);
  return match?.[1];
}

/**
 * The outcome of one failed row of a bulk write whose request was dispatched.
 * Rows of one batch share one request, so no row claims a request id.
 */
export function gadsRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  const {
    operationIdHeader: _header,
    sinceRecord: _since,
    ...options
  } = gadsWriteOutcomeOptions(0);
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
